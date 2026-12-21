import { storable } from "@dispand/runner-protocol";
import { z } from "zod";
import { emitLog, meter, recordError, tracer } from "../telemetry/index.ts";

// The skill directory (skills.sh by default, a server setting): search by keywords, and each
// result's scanners' audits. What comes back is third-party text, so a Job that reads it is
// steered (`engine/steering.ts`), and a result any scanner flags is dropped here, never shown.
// Only the keywords of the agent's call are sent, each shown in the conversation (`SKILLS_SEARCH` in
// `platform/tools.ts`), or a visitor's few plain words where the install allows it (`connector/directory.ts`),
// and only to the directory's own origin: no redirect is followed. Nothing here reads a repository:
// a candidate's commit comes from `plugins_preview`, once its marketplace is approved.
// shortcut: the `skills` CLI's `searchSkills` isn't used: it fetches through the global fetch
// (no address guard, redirects followed) and reads audits only when its telemetry is on.

/** Where the directory is, and the fetch that reaches it (in production, never Dispand's own addresses). */
export type SkillsDirectory = { url: string; fetch: typeof fetch };

/** The most words and results one search sends and keeps: a few keywords per kind of work. */
export const MAX_QUERIES = 8;
const PER_QUERY = 8;
/** Below this many installs a skill is left out (the directory's own advice: be cautious under 100). */
export const MIN_INSTALLS = 100;
/** The largest answer read from the directory. */
export const MAX_DIRECTORY_BYTES = 512 * 1024;
const TIMEOUT_MS = 30_000;
const AUDITS_AT_ONCE = 4;

/** Why a search gave nothing, in words for the agent: never the directory's own text. */
export class DirectoryError extends Error {
  override name = "DirectoryError";
}

/** A skill's repository on GitHub (`owner/repo`, in its one spelling: no `.`, `..` or `.git` alias): what `marketplaces_add` reads. A directory's other kinds of source are left out. */
const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!.*\.git$)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A skill's own segment of its id: a slug, never `.` or `..`, so its audit path stays where it is built. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const text = (max: number) => z.string().min(1).max(max).refine(storable);

const Search = z.object({
  skills: z.array(z.object({ id: text(300), name: text(200), source: text(200), installs: z.number().int().nonnegative() })).max(200),
});
const Audits = z.object({
  audits: z.array(z.object({ provider: text(100), status: text(20), riskLevel: text(20).optional(), auditedAt: text(40).optional() })).max(20),
});

export type Audit = z.infer<typeof Audits>["audits"][number];
/** One result: the skill by name, its repository, the directory's page and install count, and every scanner's audit, all passed. */
export type DirectorySkill = { id: string; name: string; repository: string; page: string; installs: number; audits: Audit[] };
export type SearchResult = {
  queries: { query: string; skills: DirectorySkill[] }[];
  /** How many results were left out, by why: a scanner flagged them, their audits couldn't be read, or too few installs. */
  leftOut: { flagged: number; unaudited: number; fewInstalls: number };
};

const traces = tracer("plugins");
const counts = meter("plugins");

/** A scanner's verdict other than a pass, or a medium or higher risk: flagged. */
export function flagged(audit: Audit): boolean {
  return audit.status.toLowerCase() !== "pass" || ["medium", "high", "critical"].includes((audit.riskLevel ?? "").toLowerCase());
}

const NOT_FOUND = Symbol("not found");

/** GETs a path of the directory as JSON: 200 only (404 as `NOT_FOUND` when `missing` allows it), no redirect, a capped body. */
async function getJson(dir: SkillsDirectory, path: string, signal: AbortSignal, missing = false): Promise<unknown> {
  const res = await dir.fetch(`${dir.url}${path}`, { redirect: "manual", signal, headers: { accept: "application/json" } });
  if (missing && res.status === 404) {
    await res.body?.cancel();
    return NOT_FOUND;
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw new DirectoryError(`status ${res.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DIRECTORY_BYTES) {
      await res.body.cancel().catch(() => undefined);
      throw new DirectoryError("too large");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const segments = (id: string) => id.split("/").map(encodeURIComponent).join("/");

/**
 * Searches the directory with each of `queries` (the call's words, sent as they are) and reads
 * each result's audits. Keeps, per query, the first results on a GitHub repository with at least
 * `MIN_INSTALLS` installs that every scanner passed; a skill not audited yet has no audits and is
 * kept, one whose audits can't be read is left out. Throws `DirectoryError` when a search fails.
 */
export function searchDirectory(dir: SkillsDirectory, queries: string[]): Promise<SearchResult> {
  return traces.startActiveSpan("plugins.skills_search", { attributes: { "dispand.skills.queries": queries.length } }, async (span) => {
    let result = "failed";
    try {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const leftOut = { flagged: 0, unaudited: 0, fewInstalls: 0 };
      const found: { query: string; skills: z.infer<typeof Search>["skills"] }[] = [];
      for (const query of queries) {
        const parsed = Search.safeParse(await getJson(dir, `/api/search?${new URLSearchParams({ q: query }).toString()}`, signal));
        if (!parsed.success) throw new DirectoryError("unexpected answer");
        const kept = parsed.data.skills.filter(
          (s) => GITHUB_REPO.test(s.source) && s.id.startsWith(`${s.source}/`) && SLUG.test(s.id.slice(s.source.length + 1)),
        );
        leftOut.fewInstalls += kept.filter((s) => s.installs < MIN_INSTALLS).length;
        found.push({ query, skills: kept.filter((s) => s.installs >= MIN_INSTALLS).slice(0, PER_QUERY) });
      }
      // Each skill's audits once, a few at a time.
      const ids = [...new Set(found.flatMap((f) => f.skills.map((s) => s.id)))];
      const audits = new Map<string, Audit[] | "unreadable">();
      for (let i = 0; i < ids.length; i += AUDITS_AT_ONCE)
        await Promise.all(
          ids.slice(i, i + AUDITS_AT_ONCE).map(async (id) => {
            try {
              const json = await getJson(dir, `/api/v1/skills/audit/${segments(id)}`, signal, true);
              const parsed = json === NOT_FOUND ? { success: true as const, data: { audits: [] } } : Audits.safeParse(json);
              audits.set(id, parsed.success ? parsed.data.audits : "unreadable");
            } catch {
              // One skill's audits unread: that skill is left out, unless the whole search ran out of time.
              if (signal.aborted) throw new DirectoryError("timeout");
              audits.set(id, "unreadable");
            }
          }),
        );
      const out: SearchResult = {
        leftOut,
        queries: found.map(({ query, skills }) => ({
          query,
          skills: skills.flatMap((s) => {
            const read = audits.get(s.id)!;
            if (read === "unreadable") return (leftOut.unaudited++, []);
            if (read.some(flagged)) return (leftOut.flagged++, []);
            return [{ id: s.id, name: s.name, repository: s.source, page: `${dir.url}/${segments(s.id)}`, installs: s.installs, audits: read }];
          }),
        })),
      };
      result = "ok";
      span.setAttributes({
        "dispand.skills.found": out.queries.reduce((n, q) => n + q.skills.length, 0),
        "dispand.skills.flagged": leftOut.flagged,
        "dispand.skills.unaudited": leftOut.unaudited,
      });
      return out;
    } catch (e) {
      recordError(span, e instanceof DirectoryError ? "directory" : e instanceof Error ? e.name : "unknown");
      emitLog("plugins", "warn", "skill search failed", { "dispand.error.kind": e instanceof Error ? e.name : "unknown" });
      // A refused address, a cut connection, a timeout or an answer of another shape: the same words for the agent.
      throw new DirectoryError("unreachable");
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.skills.searches").add(1, { "dispand.result": result });
      span.end();
    }
  });
}
