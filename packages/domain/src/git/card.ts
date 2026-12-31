import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { type JobCheckProof, runs, stagedPushes, stepRuns, tools } from "../db/schema.ts";
import { stepAgentId } from "../engine/tooling.ts";
import type { SecretBox } from "../secrets.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { connectionTarget, toolMark } from "../tools/store.ts";
import { isServed, PUBLISH_BRANCH, QUEUE_MERGE } from "./actions.ts";
import { meter } from "../telemetry/index.ts";
import { type Checks, type Condition, conditions, mergeCall, type MergeWay, type PullState, readPull } from "./merge.ts";
import { githubRepository } from "./check-token.ts";
import { repositoryKey } from "./open.ts";
import { GITHUB, publishLayers } from "./publish.ts";
import type { PushSummary } from "./stage.ts";

/** One branch of a `publish_branch` Approval's card: the push it names, as the server staged it. */
export type PublishLayerCard = {
  repository: string;
  branch: string;
  /** The branch's tip it lands on; null for a new branch. */
  oldSha: string | null;
  newSha: string;
  summary: PushSummary;
  pullRequest: { base: string; title: string; body: string; draft: boolean } | null;
  /** When a runner's check of this Job last passed on exactly `newSha`, early or at its end; null: not checked for this commit. */
  checkedAt: string | null;
};

/** What a `publish_branch` Approval's card shows: its push, a stack's, bottom first, or `gone` once one isn't staged any more. */
export type PublishCard = PublishLayerCard | { stack: PublishLayerCard[] } | { gone: true };

/**
 * The card of an Approval for `publish_branch`, read from the staged row its call names (never the agent's words): the
 * arguments approved are compared whole with the call's (`takeApproval`, the cloud's `approvedKey`), and a row never
 * changes, so what this shows is what lands. Null for any other question.
 */
export async function publishCard(
  db: Db,
  q: { runId: string; payload: { kind: string; input?: unknown }; about?: { action: string; toolId?: string } | null },
): Promise<PublishCard | null> {
  if (q.payload.kind !== "permission" || q.about?.action !== PUBLISH_BRANCH || !q.about.toolId) return null;
  // Dispand's own action only: another tool's server may list one of the same name, whose card is its own.
  const [tool] = await db.select({ catalogId: tools.catalogId }).from(tools).where(eq(tools.id, q.about.toolId));
  if (!tool || !isServed(tool.catalogId, PUBLISH_BRANCH)) return null;
  // As `publishBranch` reads them: what it would refuse has nothing to show.
  const call = publishLayers(q.payload.input);
  const repo = typeof call !== "string" && !call.repository.endsWith(".git") ? repositoryKey(call.repository) : null;
  if (typeof call === "string" || !repo) return { gone: true };
  const layers: PublishLayerCard[] = [];
  const [run] = await db.select({ proof: runs.proof }).from(runs).where(eq(runs.id, q.runId));
  // The last runner's check that ended on this commit of this branch, if it passed: GitHub's never stands for one not on GitHub
  // yet, nor an imported file's, and a later failure on the same commit takes the pass back.
  const checkedAt = (branch: string, sha: string) => {
    const last = (run?.proof ?? []).findLast(
      (p): p is JobCheckProof =>
        p.kind === "check" &&
        p.runnerId !== null &&
        !p.github &&
        !p.imported &&
        p.sha === sha &&
        p.passed !== null &&
        p.branch === branch &&
        githubRepository(p.repository)?.key === repo.key,
    );
    return last?.passed === true ? last.at : null;
  };
  for (const { branch, staged, pull_request: pr } of call.layers) {
    const [row] = await db
      .select()
      .from(stagedPushes)
      .where(
        and(
          eq(stagedPushes.id, staged),
          eq(stagedPushes.runId, q.runId),
          eq(stagedPushes.repository, repo.key),
          eq(stagedPushes.branch, branch),
          eq(stagedPushes.toolId, q.about.toolId),
        ),
      );
    // One branch gone: the whole call is refused, so nothing of it lands.
    if (!row) return { gone: true };
    layers.push({
      repository: row.repository,
      branch: row.branch,
      oldSha: row.oldSha,
      newSha: row.newSha,
      summary: row.summary,
      pullRequest: pr ? { base: pr.base, title: pr.title, body: pr.body ?? "", draft: pr.draft === true } : null,
      checkedAt: checkedAt(row.branch, row.newSha),
    });
  }
  return call.stack ? { stack: layers } : layers[0]!;
}

/** What a `queue_merge` Approval's card shows: the call, and GitHub's pull request as it is now unless it can't be read. */
export type MergeCard = { repository: string; pullRequest: number; head: string; base: string } & (
  | { unread: "private" | "unreadable" }
  | {
      title: string;
      url: string;
      branch: string;
      /** Who opened it, and whether its branch is in a fork: a pull request's text can come from anyone. */
      author: string | null;
      fork: boolean;
      way: MergeWay | null;
      checks: Checks | null;
      unresolved: number | null;
      conditions: { key: Condition; ok: boolean }[];
      /** The commit the Job's last passing check was for, when the pull request's branch is now at another (`now`). */
      outdated?: { checked: string; now: string };
    }
);

/** One card read of a pull request, shared for a minute by everyone who opens that Job's card, so reloading uses no quota. */
const PULL_SHARED_MS = 60_000;
const PULLS_KEPT = 500;
const pulls = new Map<string, { at: number; pull: Promise<PullState | string> }>();
const cardReads = meter("git").counter("dispand.git.merge_card_reads");

/** The read in flight or done within the minute is shared, so openings at once ask GitHub once; one GitHub didn't answer isn't kept. */
function sharedPull(key: string, notBefore: number, read: () => Promise<PullState | string>): Promise<PullState | string> {
  const kept = pulls.get(key);
  // One started before the Job's last pass may show a head older than the commit that pass was for: read again.
  if (kept && Date.now() - kept.at < PULL_SHARED_MS && kept.at >= notBefore) {
    cardReads.add(1, { "dispand.result": "shared" });
    return kept.pull;
  }
  const entry = {
    at: Date.now(),
    pull: read().then((pull) => {
      cardReads.add(1, { "dispand.result": typeof pull === "string" ? "unread" : "read" });
      if (typeof pull === "string" && pulls.get(key) === entry) pulls.delete(key);
      return pull;
    }),
  };
  pulls.delete(key);
  pulls.set(key, entry);
  if (pulls.size > PULLS_KEPT) pulls.delete(pulls.keys().next().value!);
  return entry.pull;
}

/**
 * The card of a waiting Approval for `queue_merge`, read from GitHub with the call's own shared sign-in and checked as the call
 * would be (`queueMerge`), on the head the call names. A person's private account isn't read for whoever lists it. Null for any
 * other question, or one whose arguments the call would refuse.
 */
export async function mergeCard(
  db: Db,
  secrets: SecretBox,
  q: {
    runId: string;
    status: string;
    stepRunId?: string | null;
    payload: { kind: string; input?: unknown };
    about?: { action: string; toolId?: string } | null;
  },
  api = GITHUB.api,
): Promise<MergeCard | null> {
  if (q.status !== "pending" || q.payload.kind !== "permission" || q.about?.action !== QUEUE_MERGE || !q.about.toolId) return null;
  const [tool] = await db.select().from(tools).where(eq(tools.id, q.about.toolId));
  const call = mergeCall(q.payload.input);
  if (!tool || !isServed(tool.catalogId, QUEUE_MERGE) || typeof call === "string") return null;
  const asked = { repository: call.repository, pullRequest: call.pullRequest, head: call.head, base: call.base };
  const [run] = await db.select().from(runs).where(eq(runs.id, q.runId));
  if (!run) return null;
  const [step] = q.stepRunId ? await db.select({ nodeId: stepRuns.nodeId }).from(stepRuns).where(eq(stepRuns.id, q.stepRunId)) : [];
  const agentId = (step ? await stepAgentId(db, run, step.nodeId) : run.agentId) ?? null;
  const chosen = await signInFor(db, tool, { runId: run.id, agentId });
  if ("refused" in chosen) return { ...asked, unread: "unreadable" };
  if (chosen.mine) return { ...asked, unread: "private" };
  let token: string | undefined;
  try {
    token = /^Bearer (\S+)$/.exec((await connectionTarget(db, secrets, chosen)).headers.authorization ?? "")?.[1];
  } catch {
    token = undefined;
  }
  // Keyed by the Job, so only those who may open it see its read, and by the tool's sign-in as it is now (`toolMark`), so a
  // replaced token reads again.
  const lastPass = Math.max(0, ...(run.proof ?? []).flatMap((p) => (p.kind === "check" && p.passed === true && p.at ? [Date.parse(p.at)] : [])));
  const key = [run.id, tool.id, toolMark(secrets, chosen), api, call.repository, call.pullRequest, call.head, call.base].join("\0");
  const pull = token ? await sharedPull(key, lastPass, () => readPull(api, token, call, AbortSignal.timeout(5_000))) : "no token";
  if (typeof pull === "string") return { ...asked, unread: "unreadable" };
  // The commit the Job's proof was for: a branch that has left it makes the proof out of date. Only shown: the call's own
  // check of head and base, when it runs, decides. Only a check of this pull request's repository and branch counts.
  // A fork's branch is in another repository than the call names: none counts for it.
  const checked = (pull.crossRepository ? [] : (run.proof ?? [])).findLast(
    (p): p is JobCheckProof =>
      p.kind === "check" &&
      p.passed === true &&
      p.sha !== null &&
      p.branch === pull.branch &&
      githubRepository(p.repository)?.key === repositoryKey(call.repository)?.key,
  )?.sha;
  return {
    ...asked,
    title: pull.title,
    url: pull.url,
    branch: pull.branch,
    author: pull.author,
    fork: pull.crossRepository,
    way: pull.way,
    checks: pull.checks,
    unresolved: pull.unresolved,
    conditions: conditions(pull, call),
    ...(checked && checked !== pull.head ? { outdated: { checked, now: pull.head } } : {}),
  };
}
