import { z } from "zod";
import { readAtMost } from "./host.ts";

// GitHub's checks on the commit a Job's "Done when" command passed on (`passes.github`, `engine/runner-check.ts`): read, never
// written, with the token of the GitHub tool that opened the repository, or anonymously when none did. Missing evidence never
// passes: a check still running, a required one not there yet, or none at all, is waited for; a required check that can't be
// read is said so, never skipped.

/** Why GitHub's checks couldn't be read, as a check's error (fixed sentences: an import keeps them, `imports/values.ts`). */
export const GITHUB_REFUSALS = {
  refused: "GitHub's checks couldn't be read: GitHub refused the repository to Dispand.",
  required: "GitHub's checks couldn't be read: the checks the branch requires couldn't be read, so none can be said to pass.",
  noTool: "GitHub's checks couldn't be read: the tool that opened the repository can't be used for this Job any more.",
  noCommit: "GitHub's checks couldn't be read: the runner didn't say which commit its check passed on.",
  notGithub: "GitHub's checks couldn't be read: the repository isn't on GitHub.",
  moved: "GitHub's checks weren't read: the branch moved past the commit the check passed on.",
  late: "GitHub's checks didn't finish within the time the trigger gives them.",
} as const;

/** What GitHub says of the commit now. `waiting` names what isn't done yet, `failed` what failed: the repository's words, content. */
export type GithubRead =
  | { state: "passed" }
  | { state: "failed"; failed: string[] }
  | { state: "waiting"; waiting: string[] }
  | { state: "moved"; head: string }
  | { state: "refused"; error: string };

/** The most bytes one answer of GitHub's is read to: a page of check runs carries their summaries, which aren't read. */
const MAX_ANSWER = 16 * 1024 * 1024;
/** The most pages of check runs, or of statuses, read of one commit: past them, the rest is missing evidence, so the check waits. */
const MAX_PAGES = 5;
const OK = new Set(["success", "neutral", "skipped"]);

const Repo = z.object({ default_branch: z.string() });
const Branch = z.object({
  commit: z.object({ sha: z.string() }),
  protected: z.boolean().optional(),
  protection: z
    .object({
      required_status_checks: z
        .object({
          contexts: z.array(z.string()).optional(),
          checks: z.array(z.object({ context: z.string(), app_id: z.number().nullable().optional() })).optional(),
        })
        .optional(),
    })
    .optional(),
});
const Pulls = z.array(z.object({ base: z.object({ ref: z.string() }) }));
const Rules = z.array(
  z.object({
    type: z.string(),
    parameters: z
      .object({ required_status_checks: z.array(z.object({ context: z.string(), integration_id: z.number().nullable().optional() })).optional() })
      .optional(),
  }),
);
const CheckRuns = z.object({
  total_count: z.number(),
  check_runs: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ id: z.number() }).nullable().optional(),
    }),
  ),
});
const Statuses = z.object({ total_count: z.number(), statuses: z.array(z.object({ context: z.string(), state: z.string() })) });

/** The tool's access to a private repository is gone (its action off, a rule, another account): read again before each request. */
export class GithubAccessGone extends Error {}

/** A check a branch requires: by its name, and from one GitHub App when `app` says which. */
export type Required = { context: string; app?: number };
type Run = z.infer<typeof CheckRuns>["check_runs"][number];

/** GitHub answered, but not now (down, slow, rate-limited): the check waits, and reads again. */
class NotNow extends Error {}
/** GitHub refused what it was asked. */
class Refused extends Error {}
/** What GitHub lists of the commit's checks is incomplete: missing evidence, waited for. */
class Partial extends Error {}

/** What a commit's checks answer to: its pull requests' bases (else the default branch), and the checks those require. */
export type Requirements = { targets: string[]; required: Required[] };
/**
 * What one read leaves for the next of the same wait: the requirements it read (kept, so a read while checks run asks GitHub for
 * the checks and the branch only), and whether it ended on what GitHub said rather than on GitHub not answering (`fresh`).
 */
export type GithubMemo = { requirements?: Requirements; fresh?: boolean; readAt?: number };
/** How often a required check none ran makes its requirements be read again: within GitHub's 60 anonymous requests an hour. */
const REQUIRED_EVERY_MS = 20 * 60_000;
/** A required set that can't be read: said so, never skipped. */
class Unreadable extends Error {}

/**
 * GitHub's checks on `sha` of `branch`, judged: its check runs and statuses, latest of each, and the checks its pull request's base
 * branch (else the default branch) requires, by branch protection or ruleset. The requirements are read once a wait (`memo`), and
 * again before a pass or a failure, which is judged on them; the branch is read last: moved past `sha`, nothing is said of it (`moved`).
 */
export async function readGithubChecks(
  api: string,
  /** The token for each request, read again before each: null reads anonymously; `GithubAccessGone` once it may not any more. */
  token: () => Promise<string | null>,
  repo: { owner: string; name: string },
  { branch, sha, memo = {}, last = false }: { branch: string; sha: string; memo?: GithubMemo; last?: boolean },
  signal: AbortSignal,
): Promise<GithubRead> {
  memo.fresh = false;
  const base = `${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const get = async <T>(path: string, schema: z.ZodType<T>, missing?: T): Promise<T> => {
    let answer: Response;
    const bearer = await token();
    try {
      // To GitHub's API (`GITHUB.api`), with a path of checked names and encoded parts: a Semgrep SSRF false positive.
      // nosemgrep
      answer = await fetch(`${base}${path}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "dispand", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
    } catch {
      throw new NotNow();
    }
    if (answer.status === 404 && missing !== undefined) {
      await answer.body?.cancel();
      return missing;
    }
    if (answer.status === 401 || answer.status === 403 || answer.status === 404 || answer.status === 429) {
      // A rate limit, primary or secondary, is GitHub's "not now", not a refusal.
      const read = answer.status === 403 ? await readAtMost(answer, 64 * 1024).catch(() => null) : (await answer.body?.cancel(), new Uint8Array());
      // A 403 whose words can't be read may be a rate limit cut short: not now, never a refusal.
      if (!read) throw new NotNow();
      const words = new TextDecoder().decode(read);
      const limited =
        answer.status === 429 || answer.headers.get("x-ratelimit-remaining") === "0" || answer.headers.has("retry-after") || /rate limit/i.test(words);
      throw limited ? new NotNow() : new Refused();
    }
    if (!answer.ok) {
      await answer.body?.cancel();
      throw new NotNow();
    }
    // At most `MAX_ANSWER` bytes: past them, what it lists is missing evidence.
    const body = await readAtMost(answer, MAX_ANSWER).catch(() => null);
    if (!body) throw new Partial();
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new NotNow();
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new NotNow();
    return parsed.data;
  };
  /**
   * Every page of a list, each item once by `key`, or `Partial`: past `MAX_PAGES`, or pages that disagree (an item seen twice, its
   * total changed, an item added meanwhile shifts the pages and may hide another).
   */
  const all = async <T>(
    path: string,
    schema: z.ZodType<{ total_count: number } & Record<string, unknown>>,
    items: (page: never) => T[],
    key: (item: T) => string | number,
  ) => {
    const got = new Map<string | number, T>();
    let total: number | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = await get(`${path}?per_page=100&page=${page}`, schema);
      if (total !== null && answer.total_count !== total) throw new Partial();
      total = answer.total_count;
      const these = items(answer as never);
      for (const item of these) {
        if (got.has(key(item))) throw new Partial();
        got.set(key(item), item);
      }
      if (got.size === total) return [...got.values()];
      if (these.length === 0 || got.size > total) break;
    }
    throw new Partial();
  };
  const head = async () => (await get(`/branches/${encodeURIComponent(branch)}`, Branch, null))?.commit.sha ?? null;
  // Every open pull request's base, each one's requirements (a branch opened into two answers to both); none, the default branch's.
  const requirements = async (): Promise<Requirements> => {
    const { default_branch } = await get("", Repo);
    const pulls = await get(`/pulls?state=open&per_page=100&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`, Pulls);
    if (pulls.length >= 100) throw new Unreadable();
    const targets = pulls.length ? [...new Set(pulls.map((p) => p.base.ref))].sort((a, b) => a.localeCompare(b)) : [default_branch];
    const required: Required[] = [];
    try {
      for (const target of targets) required.push(...(await requiredOf(get, target)));
    } catch (err) {
      throw err instanceof Refused ? new Unreadable() : err;
    }
    return { targets, required };
  };
  const said = (read: GithubRead): GithubRead => ((memo.fresh = true), read);
  try {
    let known = memo.requirements;
    if (!known) {
      // The branch first, so a push not published yet costs two requests a read, not its requirements' too.
      const at = await head();
      if (!at) {
        // Not on GitHub yet (staged, its publish still to come): waited for; a repository refused is said so.
        await get("", Repo);
        return said({ state: "waiting", waiting: [] });
      }
      if (at !== sha) return said({ state: "moved", head: at });
      known = await requirements();
      memo.requirements = known;
      memo.readAt = Date.now();
    }
    const runs = await all(
      `/commits/${sha}/check-runs`,
      CheckRuns,
      (p: z.infer<typeof CheckRuns>) => p.check_runs,
      (r) => r.id,
    );
    // The combined status lists each context once, its latest.
    const statuses = await all(
      `/commits/${sha}/status`,
      Statuses,
      (p: z.infer<typeof Statuses>) => p.statuses,
      (s) => s.context,
    );
    let judged = judge(runs, statuses, known.required);
    // Waiting on a required check none ran may be waiting on one no longer required (a pull request retargeted, a rule changed):
    // what it answers to read again, as before a verdict.
    const absent = missingOf(runs, statuses, known.required).length > 0 && (last || Date.now() - (memo.readAt ?? 0) >= REQUIRED_EVERY_MS);
    if (judged.state !== "waiting" || absent) {
      // Before a verdict, what it answers to read again (a pull request opened or retargeted, another default branch, a check
      // required meanwhile), and judged on that.
      const now = await requirements();
      memo.requirements = now;
      memo.readAt = Date.now();
      if (JSON.stringify(now) !== JSON.stringify(known)) judged = judge(runs, statuses, now.required);
    }
    // The head last: a push meanwhile makes it out of date, and uses no try.
    const at = await head();
    if (at !== sha) return said(at ? { state: "moved", head: at } : { state: "waiting", waiting: [] });
    return said(judged);
  } catch (err) {
    if (err instanceof GithubAccessGone) return { state: "refused", error: GITHUB_REFUSALS.noTool };
    if (err instanceof Unreadable) return said({ state: "refused", error: GITHUB_REFUSALS.required });
    if (err instanceof Refused) return { state: "refused", error: GITHUB_REFUSALS.refused };
    if (err instanceof NotNow || err instanceof Partial) return { state: "waiting", waiting: [] };
    throw err;
  }
}

/**
 * The checks `branch` requires: its protection's and its rulesets', as one who may read the repository sees them. A ruleset that
 * requires workflows names none of the checks they make, so what it requires can't be read.
 */
async function requiredOf(get: <T>(path: string, schema: z.ZodType<T>) => Promise<T>, branch: string): Promise<Required[]> {
  const at = await get(`/branches/${encodeURIComponent(branch)}`, Branch);
  const kept = at.protection?.required_status_checks;
  // Protected, with its protection hidden, or its required names without the sources they come from: what it requires can't be read.
  if (at.protected && !at.protection) throw new Refused();
  if (kept?.contexts?.some((c) => !kept.checks?.some((k) => k.context === c))) throw new Refused();
  const rules: z.infer<typeof Rules> = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new Refused();
    const these = await get(`/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`, Rules);
    rules.push(...these);
    if (these.length < 100) break;
  }
  // A rule requiring checks without saying which: what it requires can't be read.
  if (rules.some((r) => r.type === "required_status_checks" && !r.parameters?.required_status_checks)) throw new Refused();
  // Required code scanning is judged on its alerts, in neither list: as unreadable.
  if (rules.some((r) => r.type === "workflows" || r.type === "code_scanning")) throw new Refused();
  // An app id of -1, or none, is any source.
  const of = (context: string, app: number | null | undefined): Required => (app && app > 0 ? { context, app } : { context });
  const all = [
    ...(kept?.contexts ?? []).map((c) => of(c, null)),
    ...(kept?.checks ?? []).map((c) => of(c.context, c.app_id)),
    ...rules.flatMap((r) =>
      r.type === "required_status_checks" ? (r.parameters?.required_status_checks ?? []).map((c) => of(c.context, c.integration_id)) : [],
    ),
  ];
  return all.filter((r, i) => all.findIndex((o) => o.context === r.context && o.app === r.app) === i);
}

/**
 * A commit's checks judged: failed once any finished badly; passed once all finished well, every required one among them (from
 * its App, when one is required: a status names none, so it never stands for one), and there was at least one; else waiting,
 * with what is still running or missing.
 */
export function judge(
  runs: Pick<Run, "name" | "status" | "conclusion" | "app">[],
  statuses: { context: string; state: string }[],
  required: Required[],
): GithubRead {
  const all = [
    ...runs.map((r) => ({ name: r.name, app: r.app?.id, done: r.status === "completed", ok: r.status === "completed" && OK.has(r.conclusion ?? "") })),
    ...statuses.map((s) => ({ name: s.context, app: undefined, done: s.state !== "pending", ok: s.state === "success" })),
  ];
  const failed = all.filter((c) => c.done && !c.ok).map((c) => c.name);
  if (failed.length) return { state: "failed", failed: [...new Set(failed)] };
  const missing = missingOf(runs, statuses, required);
  const waiting = [...new Set([...all.filter((c) => !c.done).map((c) => c.name), ...missing])];
  return waiting.length || all.length === 0 ? { state: "waiting", waiting } : { state: "passed" };
}

/** The required checks no check run or status stands for: by name, and from its App when one is required. */
function missingOf(runs: Pick<Run, "name" | "app">[], statuses: { context: string }[], required: Required[]): string[] {
  return required
    .filter(
      (r) =>
        !runs.some((c) => c.name === r.context && (r.app === undefined || c.app?.id === r.app)) &&
        // A status's context, as GitHub matches it: whatever its case.
        (r.app !== undefined || !statuses.some((st) => st.context.toLowerCase() === r.context.toLowerCase())),
    )
    .map((r) => r.context);
}
