import { timingSafeEqual } from "node:crypto";
import { CHECK_MINUTES } from "@dispand/runner-protocol";
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { inScope, SYSTEM, type Scope } from "../db/scope.ts";
import { type JobCheckProof, jobNarrowings, jobRepositories, runners, runs, stagedPushes, workspaces } from "../db/schema.ts";
import type { JobIdentity } from "../platform/rights.ts";
import type { SecretBox } from "../secrets.ts";
import { REGISTRY_HOSTS } from "./narrow.ts";
import { repositoryKey } from "./open.ts";

// A check's token (`dc_`): what a runner's supervisor adds to a check's clone through the Git gateway, in place of the Job's
// token, which never leaves the Job's sessions. Only a check of a Job that holds private code, or of a branch its Job pushed
// and Dispand keeps (`staged-serve.ts`), gets one, its worker narrowed as the Job's sessions are; any other check clones
// anonymously, as a public repository is. Derived from the Job and the
// check (a MAC of the install's key), so nothing is stored. It fetches only the repository its check names, only as the Job
// may (`grantOf`), and only while that check runs: its Job over, its check's end recorded (it ran, was stopped, or was lost),
// its time limit past, or its runner marked gone, it serves nothing.

const PURPOSE = "check token";
const TOKEN = /^dc_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

export const checkTokenOf = (secrets: SecretBox, runId: string, requestId: string) =>
  `dc_${runId}.${requestId}.${secrets.mac(PURPOSE, `${runId}.${requestId}`)}`;

/** A github.com address's repository, as the gateway names it; null for any other. */
export function githubRepository(repository: string): { owner: string; name: string; key: string } | null {
  const url = URL.canParse(repository) ? new URL(repository) : null;
  return url?.hostname === "github.com" && !url.port ? repositoryKey(url.pathname.slice(1)) : null;
}

/** The Job whose running check `token` names, in its run's scope, with the repository and branch that check names; null once that check ended, or for any other string. */
export async function jobOfCheckToken(
  db: Db,
  secrets: SecretBox,
  token: string,
): Promise<{ job: JobIdentity & { scope: Required<Scope> }; repository: string; branch: string } | null> {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [, runId, requestId, mac] = m as unknown as [string, string, string, string];
  const expected = Buffer.from(secrets.mac(PURPOSE, `${runId}.${requestId}`));
  if (expected.length !== Buffer.byteLength(mac) || !timingSafeEqual(expected, Buffer.from(mac))) return null;
  // By ids and statuses, under SYSTEM: the MAC is all there is. Its proof, which says whether the check still runs, is
  // read again in the run's own scope.
  const [run] = await inScope(SYSTEM, () =>
    db
      .select({
        ...{ ownerId: runs.ownerId, agentId: runs.agentId, traceId: runs.traceId, spanId: runs.spanId, workspaceId: runs.workspaceId },
        organizationId: workspaces.organizationId,
      })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(and(eq(runs.id, runId), eq(runs.source, "agent"), inArray(runs.status, ["running", "waiting"]))),
  );
  if (!run?.agentId || !run.ownerId) return null;
  const scope = { userId: run.ownerId, organizationId: run.organizationId, workspaceId: run.workspaceId };
  const [live] = await inScope(scope, () => db.select({ proof: runs.proof, trigger: runs.trigger }).from(runs).where(eq(runs.id, runId)));
  const check = live?.proof?.find((p): p is JobCheckProof => p.kind === "check" && p.requestId === requestId && p.at === null);
  if (!check?.runnerId) return null;
  // Past its time limit, and the two minutes a runner takes to make its worker, its runner ended it, recorded or not (a restart).
  const minutes = ("doneWhen" in live!.trigger ? live!.trigger.doneWhen?.passes?.minutes : undefined) ?? CHECK_MINUTES.max;
  if (Date.now() > Date.parse(check.startedAt) + (minutes + 2) * 60_000) return null;
  // Its runner marked gone serves nothing more, though its check's end isn't recorded yet.
  const [runner] = await inScope(SYSTEM, () =>
    db
      .select({ id: runners.id })
      .from(runners)
      .where(and(eq(runners.id, check.runnerId!), isNull(runners.revokedAt))),
  );
  if (!runner) return null;
  // `runners`: the one the check runs on, which fetches with this token (`answerHeld`).
  const job = {
    runId,
    ownerId: run.ownerId,
    workspaceId: run.workspaceId,
    agentId: run.agentId,
    scope,
    traceId: run.traceId,
    spanId: run.spanId,
    runners: [runner.id],
  };
  return { job, repository: check.repository, branch: check.branch };
}

/**
 * How a Job's check of `branch` of `repository` reaches it, read in `tx` under the run's lock: once the Job holds private code,
 * or the branch is one it pushed and Dispand keeps (which only the gateway serves, `staged-serve.ts`), through
 * the gateway at its canonical address, narrowed to the registries as its sessions are, and only for a repository the Job may
 * fetch now (ready, and opened since it was last steered, as `grantOf` serves it), else not at all (`notOpened`): no check reaches past
 * what the Job opened, nor wider than its sessions. Otherwise anonymously (null), as before.
 */
export async function checkRoute(
  tx: Tx,
  runId: string,
  { repository, branch }: { repository: string; branch: string },
): Promise<{ repository: string; narrow: string[] } | null | "notOpened"> {
  const repo = githubRepository(repository);
  const staged = () =>
    repo ? tx.$count(stagedPushes, and(eq(stagedPushes.runId, runId), eq(stagedPushes.repository, repo.key), eq(stagedPushes.branch, branch))) : 0;
  if ((await tx.$count(jobNarrowings, eq(jobNarrowings.runId, runId))) === 0 && (await staged()) === 0) return null;
  const [opened] = repo
    ? await tx
        .select({ runId: jobRepositories.runId })
        .from(jobRepositories)
        .innerJoin(runs, eq(runs.id, jobRepositories.runId))
        .where(
          and(
            eq(jobRepositories.runId, runId),
            eq(jobRepositories.repository, repo.key),
            // As `grantOf` serves it: ready (not still waiting for its session to narrow), and opened since the Job was last steered.
            eq(jobRepositories.pending, false),
            or(isNull(runs.steeredAt), gte(jobRepositories.openedAt, runs.steeredAt)),
          ),
        )
    : [];
  if (!opened || !repo) return "notOpened";
  return { repository: `https://github.com/${repo.owner}/${repo.name}`, narrow: [...REGISTRY_HOSTS] };
}
