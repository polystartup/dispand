import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { publishedBranches } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";
import { repositoryKey } from "./open.ts";

// `queue_merge` (`git/actions.ts`): merges a pull request from a branch Dispand published for the calling agent, at the head the
// person approved, through the base branch's merge queue when it has one. GitHub's own rules decide everything else: each write
// names the head (`expectedHeadOid`), so a pull request that moved is never merged. It always asks (`engine/tooling.ts`).

const MergeArgs = z.strictObject({
  repository: z.string().max(200),
  pull_request: z.number().int().positive(),
  head: z.string().regex(/^[0-9a-f]{40}$/),
  base: z.string().min(1).max(200),
});
export type MergeCall = { repository: string; pullRequest: number; head: string; base: string; repo: { owner: string; name: string; key: string } };

/** A call's arguments, as its card and its run read them; a string says why they can't be what it asks. */
export function mergeCall(args: unknown): MergeCall | string {
  const parsed = MergeArgs.safeParse(args);
  const repo = parsed.success && !parsed.data.repository.endsWith(".git") ? repositoryKey(parsed.data.repository) : null;
  if (!parsed.success || !repo)
    return "Give `repository` as owner/name, `pull_request` as its number, `head` as the full commit its branch is at, and `base` as the branch it merges into.";
  const { repository, pull_request: pullRequest, head, base } = parsed.data;
  return { repository, pullRequest, head, base, repo };
}

/** The checks reported on a commit: the required ones, or all of them when none is required. */
export type Checks = { passed: number; failed: number; pending: number };
export type MergeWay = "queue" | "squash" | "merge" | "rebase";

/** A pull request as GitHub shows it now, with what decides whether and how it may merge. */
export type PullState = {
  id: string;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  branch: string;
  head: string;
  base: string;
  crossRepository: boolean;
  mergeState: string;
  queued: boolean;
  /** How it would merge: its base's queue, or the first method the repository allows; null when it allows none. */
  way: MergeWay | null;
  /** Unresolved review threads; null when there are more than one read shows. */
  unresolved: number | null;
  /** On the call's head; null when there are more than one read shows. */
  checks: Checks | null;
  /** Another open pull request's branch is its base: the one below merges first. */
  stacked: boolean;
};

const LOOK_MS = 15_000;
const counts = meter("git");
const counted = (result: string) => counts.counter("dispand.git.merges").add(1, { "dispand.result": result });

const QUERY = `query($owner: String!, $name: String!, $number: Int!, $head: GitObjectID!, $base: String!) {
  repository(owner: $owner, name: $name) {
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    mergeQueue(branch: $base) { id }
    below: pullRequests(headRefName: $base, states: OPEN, first: 20) { totalCount nodes { isCrossRepository } }
    pullRequest(number: $number) {
      id title url state isDraft headRefName headRefOid baseRefName isCrossRepository mergeStateStatus
      mergeQueueEntry { id }
      reviewThreads(first: 100) { totalCount nodes { isResolved } }
    }
    object(oid: $head) { ... on Commit { statusCheckRollup { contexts(first: 100) { totalCount nodes {
      __typename
      ... on CheckRun { status conclusion isRequired(pullRequestNumber: $number) }
      ... on StatusContext { state isRequired(pullRequestNumber: $number) }
    } } } } }
  }
}`;

type Context = { __typename: string; status?: string; conclusion?: string | null; state?: string; isRequired?: boolean };
type Answer = {
  squashMergeAllowed: boolean;
  mergeCommitAllowed: boolean;
  rebaseMergeAllowed: boolean;
  mergeQueue: { id: string } | null;
  below: { totalCount: number; nodes: { isCrossRepository: boolean }[] };
  pullRequest: {
    id: string;
    title: string;
    url: string;
    state: PullState["state"];
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    isCrossRepository: boolean;
    mergeStateStatus: string;
    mergeQueueEntry: { id: string } | null;
    reviewThreads: { totalCount: number; nodes: { isResolved: boolean }[] };
  } | null;
  object: { statusCheckRollup?: { contexts: { totalCount: number; nodes: Context[] } } | null } | null;
};

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);

/** Counts `contexts`: the required ones, or all when none is required. A check run still running is pending whatever it says. */
export function countChecks(contexts: Context[]): Checks {
  const required = contexts.filter((c) => c.isRequired);
  const counted: Checks = { passed: 0, failed: 0, pending: 0 };
  for (const c of required.length ? required : contexts) {
    const result = c.__typename === "CheckRun" ? (c.status === "COMPLETED" ? (c.conclusion ?? "") : "") : (c.state ?? "");
    counted[PASSED.has(result) ? "passed" : FAILED.has(result) ? "failed" : "pending"]++;
  }
  return counted;
}

/** One GraphQL request with the tool's token: its `data`, a refusal's first words, or `lost` when GitHub's answer can't be read. */
async function graphql<T>(
  api: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ data: T } | { error: string } | "lost"> {
  try {
    // To GitHub's own API (or a test's): a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${api}/graphql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "dispand" },
      body: JSON.stringify({ query, variables }),
      redirect: "manual",
      signal,
    });
    const body = (await answer.json().catch(() => null)) as { data?: T | null; errors?: { message?: unknown; path?: unknown }[] } | null;
    if (answer.status >= 500 || !body) return "lost";
    if (answer.status !== 200) return { error: `GitHub answered ${answer.status}.` };
    if (body.errors?.length) {
      // GitHub's refusal only when the operation itself failed and gave nothing: an error deeper in its answer may follow a write that went.
      const top: unknown = body.data && typeof body.data === "object" ? (Object.values(body.data) as unknown[])[0] : null;
      const refused = top == null && body.errors.every((e) => !Array.isArray(e.path) || e.path.length <= 1);
      const message = body.errors[0]?.message;
      return refused ? { error: typeof message === "string" ? message.slice(0, 300) : "GitHub refused it." } : "lost";
    }
    return body.data ? { data: body.data } : "lost";
  } catch {
    return "lost";
  }
}

/** The pull request the call names, as GitHub shows it now; a string when it can't be read. */
export async function readPull(api: string, token: string, call: MergeCall, signal: AbortSignal): Promise<PullState | string> {
  const read = await graphql<{ repository: Answer | null }>(
    api,
    token,
    QUERY,
    { owner: call.repo.owner, name: call.repo.name, number: call.pullRequest, head: call.head, base: call.base },
    AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]),
  );
  if (read === "lost") return "GitHub couldn't be read.";
  if ("error" in read) return `GitHub couldn't be read: ${read.error}`;
  const r = read.data.repository;
  const pr = r?.pullRequest;
  if (!r || !pr) return `Pull request #${call.pullRequest} of ${call.repository} wasn't found with this tool's account.`;
  const contexts = r.object?.statusCheckRollup?.contexts;
  return {
    id: pr.id,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    draft: pr.isDraft,
    branch: pr.headRefName,
    head: pr.headRefOid,
    base: pr.baseRefName,
    crossRepository: pr.isCrossRepository,
    mergeState: pr.mergeStateStatus,
    queued: pr.mergeQueueEntry !== null,
    way: r.mergeQueue ? "queue" : r.squashMergeAllowed ? "squash" : r.mergeCommitAllowed ? "merge" : r.rebaseMergeAllowed ? "rebase" : null,
    unresolved: pr.reviewThreads.totalCount > pr.reviewThreads.nodes.length ? null : pr.reviewThreads.nodes.filter((t) => !t.isResolved).length,
    checks: !contexts ? { passed: 0, failed: 0, pending: 0 } : contexts.totalCount > contexts.nodes.length ? null : countChecks(contexts.nodes),
    // From this repository's own branch: a fork's branch of the same name isn't below it. More than one read shows counts as below.
    stacked: r.below.totalCount > r.below.nodes.length || r.below.nodes.some((p) => !p.isCrossRepository),
  };
}

/** Whether the call's agent published the pull request's branch with this tool, at the head the call names (`published_branches`). */
export async function ours(db: Db, toolId: string, call: MergeCall, branch: string, agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  const [row] = await db
    .select({ agentId: publishedBranches.agentId, sha: publishedBranches.sha })
    .from(publishedBranches)
    .where(and(eq(publishedBranches.toolId, toolId), eq(publishedBranches.repository, call.repo.key), eq(publishedBranches.branch, branch)));
  return row?.agentId === agentId && row.sha === call.head;
}

/** What must hold before it merges, in the order a card lists them, each with whether it does. */
export type Condition = "open" | "head" | "ours" | "mergeable" | "threads" | "checks" | "below";
export function conditions(pull: PullState, call: MergeCall, isOurs: boolean): { key: Condition; ok: boolean }[] {
  const clean = pull.mergeState === "CLEAN" || pull.mergeState === "HAS_HOOKS";
  return [
    { key: "open", ok: pull.state === "OPEN" && !pull.draft },
    { key: "head", ok: pull.head === call.head && pull.base === call.base },
    { key: "ours", ok: isOurs && !pull.crossRepository },
    // Without a queue, GitHub must say it may merge now: an account that may bypass the branch's rules never merges past them here.
    { key: "mergeable", ok: pull.way !== null && (pull.way === "queue" ? pull.mergeState !== "DIRTY" && pull.mergeState !== "UNKNOWN" : clean) },
    { key: "threads", ok: pull.unresolved === 0 },
    { key: "checks", ok: pull.checks !== null && pull.checks.failed === 0 && pull.checks.pending === 0 },
    { key: "below", ok: !pull.stacked },
  ];
}

/** Why a call is refused at the first condition that fails, in a few words for its agent. */
function refusedText(key: Condition, c: MergeCall, p: PullState): string {
  switch (key) {
    case "open":
      return `#${c.pullRequest} is ${p.draft ? "a draft" : p.state.toLowerCase()}: only an open pull request, ready for review, merges.`;
    case "head":
      return p.head !== c.head
        ? `#${c.pullRequest} is at ${p.head.slice(0, 7)} now, not ${c.head.slice(0, 7)}: what was approved isn't what would merge. Call again with its head.`
        : `#${c.pullRequest} merges into ${p.base} now, not ${c.base}. Call again with its base.`;
    case "ours":
      return `#${c.pullRequest} isn't from a branch you published at ${c.head.slice(0, 7)} with this tool: only those merge from here. A person merges the others on GitHub.`;
    case "mergeable":
      return p.way === null
        ? "The repository allows no merge method."
        : `GitHub doesn't let #${c.pullRequest} merge now (${p.mergeState.toLowerCase()}): see its page.`;
    case "threads":
      return p.unresolved === null
        ? `#${c.pullRequest} has more review threads than Dispand reads.`
        : `#${c.pullRequest} has ${p.unresolved} unresolved review thread(s).`;
    case "checks":
      return p.checks === null
        ? `#${c.pullRequest}'s commit has more checks than Dispand reads.`
        : `On ${c.head.slice(0, 7)}, ${p.checks.failed} check(s) failed and ${p.checks.pending} haven't finished.`;
    case "below":
      return `#${c.pullRequest} builds on another open pull request's branch, ${p.base}: merge that one first.`;
  }
}

const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { pullRequest { baseRefName } } } }`;
const MERGE = `mutation($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!, $subject: String!) {
  mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method, commitHeadline: $subject }) { pullRequest { baseRefName } }
}`;

const done = (call: MergeCall, pull: Pick<PullState, "url" | "base">, way: "queued" | "merged"): ToolResult => ({
  text:
    way === "queued"
      ? `Added #${call.pullRequest} to ${pull.base}'s merge queue at ${call.head.slice(0, 7)}: GitHub merges it once the queue's checks pass. ${pull.url}`
      : `Merged #${call.pullRequest} into ${pull.base} at ${call.head.slice(0, 7)}: ${pull.url}`,
  isError: false,
});
const refusal = (text: string): ToolResult => ({ text, isError: true });

/** Merges the pull request `args` name with the GitHub tool `toolId` and its token, for the agent of `work`. */
export async function queueMerge(
  deps: { db: Db; api: string },
  { toolId, token }: { toolId: string; token: string | undefined },
  work: Work,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (!("runId" in work) || !work.agentId) return refusal("Only an agent's Job merges a pull request.");
  const call = mergeCall(args);
  if (typeof call === "string") return refusal(call);
  if (!token) return refusal("The tool has no token: add one on its page.");
  const pull = await readPull(deps.api, token, call, signal);
  if (typeof pull === "string") return (counted("unread"), refusal(pull));
  // Already where the call would put it, at that head: nothing to send again.
  if (pull.head === call.head && pull.base === call.base && (pull.state === "MERGED" || pull.queued))
    return done(call, pull, pull.state === "MERGED" ? "merged" : "queued");
  const failed = conditions(pull, call, await ours(deps.db, toolId, call, pull.branch, work.agentId)).find((c) => !c.ok);
  if (failed) return (counted("refused"), refusal(refusedText(failed.key, call, pull)));
  const sent =
    pull.way === "queue"
      ? await graphql<unknown>(deps.api, token, ENQUEUE, { id: pull.id, head: call.head }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
      : await graphql<unknown>(
          deps.api,
          token,
          MERGE,
          { id: pull.id, head: call.head, method: pull.way!.toUpperCase(), subject: `${pull.title} (#${call.pullRequest})` },
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
  const way = pull.way === "queue" ? "queued" : "merged";
  if (sent !== "lost" && "error" in sent) return (counted("refused"), refusal(`GitHub didn't merge #${call.pullRequest}: ${sent.error}`));
  if (sent !== "lost") {
    // Its base in GitHub's answer: one retargeted between the read and the write is said, never reported as the approved merge.
    const answered = sent.data as {
      enqueuePullRequest?: { mergeQueueEntry?: { pullRequest?: { baseRefName?: string } } };
      mergePullRequest?: { pullRequest?: { baseRefName?: string } };
    };
    const base = (answered.enqueuePullRequest?.mergeQueueEntry?.pullRequest ?? answered.mergePullRequest?.pullRequest)?.baseRefName;
    if (base !== call.base)
      return (
        counted("retargeted"),
        refusal(`GitHub ${way} #${call.pullRequest}, but into ${base ?? "a branch it didn't name"}, not ${call.base}: it was retargeted. Tell a person.`)
      );
    return (counted(way), done(call, pull, way));
  }
  // Lost: only what GitHub shows at that head settles it (`look.ts`); anything else leaves the call uncertain.
  const seen = await readPull(deps.api, token, call, AbortSignal.timeout(LOOK_MS));
  const landed = typeof seen !== "string" && seen.head === call.head && seen.base === call.base && (seen.state === "MERGED" || seen.queued);
  counts.counter("dispand.git.looks").add(1, { "dispand.result": landed ? "landed" : "unknown" });
  if (landed) return (counted(way), done(call, seen, seen.state === "MERGED" ? "merged" : "queued"));
  counted("lost");
  return {
    text: `GitHub's answer was lost: whether #${call.pullRequest} merged or was queued is unknown. Check on GitHub before asking again.`,
    isError: true,
    unanswered: true,
  };
}
