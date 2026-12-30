import { dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import { z } from "zod";
import { PULL_UNTIL } from "../db/schema.ts";
import type { Condition } from "../engine/conditions.ts";
import type { Waited } from "../engine/engine.ts";
import { DAY_MS, WAITING_TEXT } from "../engine/waits.ts";
import type { PlatformApp } from "../platform/call.ts";
import { meter } from "../telemetry/index.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";
import { DEFAULT_WAIT_DAYS, MAX_WAIT_DAYS } from "../workflows/model.ts";
import { checksTokenOf } from "./credential.ts";
import { GithubAccessGone, type GithubMemo, readGithubChecks } from "./github-checks.ts";
import { readAtMost } from "./host.ts";
import { repositoryKey } from "./open.ts";
import { closedWords, type PullSaid, SAID_MAX, saidText } from "./pull-words.ts";

// `wait_for_pull_request` (`git/actions.ts`): a Job's agent waits for a pull request on GitHub, holding nothing, as `jobs_wait`
// waits (`engine/waits.ts`): a row with a deadline, Change deadline and Go on now. Dispand looks at GitHub on a schedule
// (`Engine.lookPullRequests`), outside any transaction, and writes what it saw on the wait (`seen`); the settle decides from that
// alone (`engine/conditions.ts`). It reads as a Done when check's GitHub checks are read (`pullToken`): with the grant of a
// repository the Job opened with `checkout_repository`, else anonymously.

/**
 * What a look saw: the checks on the pull request's current head passed or failed (`failed`: their names, GitHub's words), reviews
 * or comments arrived since the wait was made (`said`), not yet, it closed (`commit`: its merge commit), or it can't be read.
 */
export type PullSeen =
  | { state: "passed" }
  | { state: "failed"; failed: string[] }
  | { state: "reviewed"; said: PullSaid[] }
  | { state: "waiting" }
  | { state: "closed"; merged: boolean; commit?: string }
  | { state: "refused"; error: string };

/** Why a pull request couldn't be read (fixed sentences, said to the agent). */
export const PULL_REFUSALS = {
  checkout: "Turn on checkout_repository on this GitHub tool: wait_for_pull_request reads GitHub with the access it gives this Job.",
  access:
    "The GitHub tool no longer lets this Job read the repository: its checkout_repository action is off, a rule of the tool refuses the repository, or its account changed.",
  missing: "GitHub didn't show this pull request: check its number, and open a private repository with checkout_repository first.",
  fork: "This pull request's branch is in another repository (a fork): Dispand reads only the checks of branches in the repository itself.",
} as const;

const counts = meter("git");

const WaitArgs = z.strictObject({
  repository: z.string().max(200),
  pull_request: z.number().int().positive().max(2_147_483_647),
  until: z.enum(PULL_UNTIL),
  deadline: z.iso.datetime({ offset: true }).optional(),
});

export type PullWaitCall = { repo: { owner: string; name: string; key: string }; pullRequest: number; until: (typeof PULL_UNTIL)[number]; dueAt: Date };

/** A call's arguments, its deadline 7 days away by default and at most 90; a string says why they can't be what it asks. */
export function pullWaitCall(args: unknown, now = Date.now()): PullWaitCall | string {
  const parsed = WaitArgs.safeParse(args);
  const repo = parsed.success && !parsed.data.repository.endsWith(".git") ? repositoryKey(parsed.data.repository) : null;
  if (!parsed.success || !repo)
    return `Give \`repository\` as owner/name, \`pull_request\` as its number, \`until\` as checks, review or merged, and \`deadline\` (ISO 8601), if any, between now and ${MAX_WAIT_DAYS} days from now.`;
  const dueAt = new Date(parsed.data.deadline ?? now + DEFAULT_WAIT_DAYS * DAY_MS);
  if (dueAt.getTime() <= now || dueAt.getTime() > now + MAX_WAIT_DAYS * DAY_MS) return `Pick a deadline between now and ${MAX_WAIT_DAYS} days from now.`;
  return { repo, pullRequest: parsed.data.pull_request, until: parsed.data.until, dueAt };
}

const Pull = z.object({
  state: z.enum(["open", "closed"]),
  merged: z.boolean().optional(),
  merge_commit_sha: z.string().nullish(),
  head: z.object({ sha: z.string(), ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
});

const Login = z.object({ login: z.string() }).nullable();
const Said = { user: Login, body: z.string().nullish(), author_association: z.string().nullish() };
const Reviews = z.array(z.object({ ...Said, state: z.string(), submitted_at: z.string().nullish() }));
const Comments = z.array(z.object({ ...Said, created_at: z.string(), path: z.string().nullish() }));
const User = z.object({ login: z.string() });

/** What a wait's last look left for its next: a branch's requirements (`GithubMemo`), and the login of the account it reads with (`self`). */
export type PullMemo = GithubMemo & { self?: string | null };

/** The most characters of each review or comment told: past it the agent reads the rest on GitHub. */
const SAID_CHARS = 2_000;

/**
 * One GET of GitHub's API (`path`), its access read for the request (`token`), parsed by `shape`; `lost` when GitHub didn't answer now, or not as expected.
 */
async function readGithub<T>(
  api: string,
  token: () => Promise<string | null>,
  /** After the API's root: `repoPath` for a repository's. */
  path: string,
  shape: z.ZodType<T>,
  signal: AbortSignal,
): Promise<T | { refused: string } | "lost"> {
  const bearer = await token();
  let answer: Response;
  try {
    // To GitHub's API (`GITHUB.api`), with a path of encoded parts: a Semgrep SSRF false positive.
    // nosemgrep
    answer = await fetch(`${api}/${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "dispand", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
  } catch {
    return "lost";
  }
  // A rate limit, or GitHub down, is "not now"; a repository or pull request it won't show, a refusal.
  if (answer.status === 404 || answer.status === 401) return (await answer.body?.cancel(), { refused: PULL_REFUSALS.missing });
  if (!answer.ok) return (await answer.body?.cancel(), "lost");
  const body = await readAtMost(answer, 1024 * 1024).catch(() => null);
  if (!body) return "lost";
  try {
    const parsed = shape.safeParse(JSON.parse(new TextDecoder().decode(body)));
    return parsed.success ? parsed.data : "lost";
  } catch {
    return "lost";
  }
}

const REVIEW_KINDS: Record<string, PullSaid["kind"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes", COMMENTED: "reviewed", DISMISSED: "reviewed" };

/** A repository's API path: `rest` after its `repos/owner/name/`, each part encoded. */
const repoPath = (repo: { owner: string; name: string }, rest: string) => `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/${rest}`;

const ROLES: Record<string, PullSaid["role"]> = { OWNER: "owner", MEMBER: "member", COLLABORATOR: "collaborator" };

/**
 * The reviews and comments on a pull request since `since`, oldest first: its reviews (a pending one, not submitted, isn't
 * one), its review comments on lines and its comments in the conversation, each with its author's role in the repository, but
 * none the account Dispand reads with wrote (`self`, read once a wait: the agent's own, when the Job opened the repository).
 * `lost` when GitHub didn't answer one of them now.
 */
async function readSaid(
  api: string,
  token: () => Promise<string | null>,
  { repo, number, since, memo }: { repo: { owner: string; name: string }; number: number; since: Date; memo: PullMemo },
  signal: AbortSignal,
): Promise<PullSaid[] | { refused: string } | "lost"> {
  if (memo.self === undefined) {
    // Anonymous, it is nobody's: GitHub can't say whose comments are the tool's then.
    const user = (await token()) ? await readGithub(api, token, "user", User, signal) : null;
    if (user === "lost") return user;
    memo.self = user && !("refused" in user) ? user.login.toLowerCase() : null;
  }
  const after = encodeURIComponent(since.toISOString());
  // shortcut: one page of 100 reviews (GitHub lists them oldest first, without a since), enough for a wait's pull request; read the last page when one has more.
  const reviews = await readGithub(api, token, repoPath(repo, `pulls/${number}/reviews?per_page=100`), Reviews, signal);
  if (reviews === "lost" || "refused" in reviews) return reviews;
  const lines = await readGithub(api, token, repoPath(repo, `pulls/${number}/comments?per_page=100&since=${after}`), Comments, signal);
  if (lines === "lost" || "refused" in lines) return lines;
  const talk = await readGithub(api, token, repoPath(repo, `issues/${number}/comments?per_page=100&since=${after}`), Comments, signal);
  if (talk === "lost" || "refused" in talk) return talk;
  const said: [number, PullSaid][] = [];
  const who = (s: { user: z.infer<typeof Login>; author_association?: string | null | undefined }) => ({
    by: s.user?.login ?? "ghost",
    role: ROLES[s.author_association ?? ""] ?? ("none" as const),
  });
  // By code point: a cut through an emoji would leave half of it, which the database refuses.
  const text = (body: string | null | undefined) =>
    Array.from(body ?? "")
      .slice(0, SAID_CHARS)
      .join("");
  for (const r of reviews) {
    const kind = REVIEW_KINDS[r.state];
    if (kind && r.submitted_at) said.push([Date.parse(r.submitted_at), { ...who(r), kind, text: text(r.body) }]);
  }
  for (const c of lines) said.push([Date.parse(c.created_at), { ...who(c), kind: "comment", text: text(c.body), ...(c.path ? { path: c.path } : {}) }]);
  for (const c of talk) said.push([Date.parse(c.created_at), { ...who(c), kind: "comment", text: text(c.body) }]);
  return said
    .filter(([at, s]) => at > since.getTime() && s.by.toLowerCase() !== memo.self)
    .sort(([a], [b]) => a - b)
    .slice(0, SAID_MAX)
    .map(([, s]) => s);
}

/**
 * The token each request reads with, read again before each (`checksTokenOf`), as a Done when check's GitHub checks are read: the
 * tool's that opened the repository for the Job, with its access as the gateway would serve it now; none when the Job didn't open it
 * (or opened it while public), so GitHub shows only what it shows anyone. Started with one, never on without it; `stop`: its
 * organization refused, no request more.
 */
export function pullToken(
  app: Pick<PlatformApp, "db" | "secrets">,
  runId: string,
  repo: { owner: string; name: string; key: string },
  stop?: () => Promise<boolean>,
): () => Promise<string | null> {
  let had = false;
  return async () => {
    if (await stop?.()) throw new GithubAccessGone();
    const now = await checksTokenOf(app, runId, repo);
    if ("refused" in now || (had && !now.token)) throw new GithubAccessGone();
    had = !!now.token;
    return now.token;
  };
}

/**
 * One look at a pull request for its wait (`until`): closed says so, with its merge commit; for `merged`, nothing more is read. For
 * `review`, its reviews and comments since the wait was made (`since`). For `checks`, its branch in another repository is refused,
 * else GitHub's checks on its head now (`readGithubChecks`), so a push meanwhile is followed. GitHub not answering now is
 * `waiting`, looked at again.
 */
export async function lookPull(
  api: string,
  /** The token for each request, read again before each; `GithubAccessGone` once the Job may not read with it any more. */
  token: () => Promise<string | null>,
  /** The pull request, what the wait is for and since when, and what its last look left (`GithubMemo`): the requirements, read again only when due. */
  {
    repo,
    number,
    until,
    since,
    memo = {},
  }: { repo: { owner: string; name: string }; number: number; until: PullWaitCall["until"]; since: Date; memo?: PullMemo },
  signal: AbortSignal,
): Promise<PullSeen> {
  try {
    const pull = await readGithub(api, token, repoPath(repo, `pulls/${number}`), Pull, signal);
    if (pull === "lost") return { state: "waiting" };
    if ("refused" in pull) return { state: "refused", error: pull.refused };
    if (pull.state === "closed")
      return { state: "closed", merged: pull.merged === true, ...(pull.merged && pull.merge_commit_sha ? { commit: pull.merge_commit_sha } : {}) };
    if (until === "merged") return { state: "waiting" };
    if (until === "review") {
      const said = await readSaid(api, token, { repo, number, since, memo }, signal);
      if (said === "lost") return { state: "waiting" };
      if ("refused" in said) return { state: "refused", error: said.refused };
      return said.length ? { state: "reviewed", said } : { state: "waiting" };
    }
    if (pull.head.repo?.full_name.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase()) return { state: "refused", error: PULL_REFUSALS.fork };
    const read = await readGithubChecks(api, token, repo, { branch: pull.head.ref, sha: pull.head.sha, memo }, signal);
    switch (read.state) {
      case "passed":
        return { state: "passed" };
      case "failed":
        return { state: "failed", failed: read.failed };
      case "refused":
        return { state: "refused", error: read.error };
      // Moved between the two reads: the next look reads the new head.
      default:
        return { state: "waiting" };
    }
  } catch (err) {
    if (err instanceof GithubAccessGone) return { state: "refused", error: PULL_REFUSALS.access };
    throw err;
  }
}

/** What the agent is told when its call needs no wait: what the look at the call saw. */
function alreadyText(seen: Exclude<PullSeen, { state: "waiting" | "refused" }>, pr: string): string {
  if (seen.state === "closed") return `P${pr.slice(1)} was ${closedWords(seen)} already: nothing to wait for.`;
  if (seen.state === "reviewed") return `${saidText(seen.said, pr)}`;
  if (seen.state === "passed") return `The checks on ${pr} finished and passed already: nothing to wait for.`;
  const tag = dataTag();
  return `A check on ${pr} failed already, so they can't pass; others may still be running.\nThe checks that failed, as GitHub names them:\n${dataBlock(tag, seen.failed.join("\n"))}\n\n${dataRule(tag)}`;
}

const refusal = (text: string): ToolResult => ({ text, isError: true });

/**
 * `wait_for_pull_request`: one look at once, with the access its waits read with (`pullToken`), so a pull
 * request it can't read is refused now rather than at its deadline, and one with nothing left to wait for is answered now; else
 * the wait (`Engine.waitFor`), looked at from a minute on. Its turn ends there.
 */
export async function waitForPullRequest(
  deps: {
    app: Pick<PlatformApp, "db" | "secrets">;
    api: string;
    wait?: ((runId: string, condition: Condition) => Promise<Waited>) | undefined;
  },
  { checkout }: { checkout: boolean },
  work: Work,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  const result = (r: string, out: ToolResult) => (counts.counter("dispand.git.pull_waits").add(1, { "dispand.result": r }), out);
  if (!("runId" in work) || !work.agentId || !deps.wait) return result("refused", refusal("Only an agent's Job waits for a pull request."));
  const call = pullWaitCall(args);
  if (typeof call === "string") return result("invalid", refusal(call));
  if (!checkout) return result("refused", refusal(PULL_REFUSALS.checkout));
  // Reviews count from the call on, the wait's own time (`createdAt`): at the call, only whether it is closed is read.
  const made = new Date();
  const seen = await lookPull(
    deps.api,
    pullToken(deps.app, work.runId, call.repo),
    { repo: call.repo, number: call.pullRequest, until: call.until === "review" ? "merged" : call.until, since: made },
    signal,
  );
  const pr = `pull request #${call.pullRequest} of ${call.repo.key}`;
  if (seen.state === "refused") return result("refused", refusal(seen.error));
  if (seen.state !== "waiting") return result("already", { text: alreadyText(seen, pr), isError: false });
  // Cancelled meanwhile (its read cut short reads as GitHub not answering): no wait is made for a call nobody waits for.
  if (signal.aborted) return result("refused", refusal("The call was cancelled before its wait was made."));
  const { outcome } = await deps.wait(work.runId, {
    ...{ kind: "pull_request", runIds: null, match: null, dueAt: call.dueAt, createdAt: made },
    ...{ repository: call.repo.key, pullRequest: call.pullRequest, until: call.until },
    ...{ seen, lookAt: new Date(Date.now() + 60_000) },
  });
  if (outcome === "full") return result("full", refusal("This workspace has too many waits open: go on without waiting, or check again later."));
  if (outcome !== "waiting") return result("not-here", refusal("This Job can't wait now: it has no session going."));
  return result("waiting", { text: WAITING_TEXT, isError: false });
}
