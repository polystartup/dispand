import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { jobRepositories, runs } from "../db/schema.ts";
import { judgeCall, toolingOf } from "../engine/tooling.ts";
import type { PlatformApp } from "../platform/call.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { connectionTarget, toolMark } from "../tools/store.ts";
import { CHECKOUT_REPOSITORY } from "./actions.ts";

// The credential a Job's GitHub tool lends what Dispand fetches or reads for it: the gateway's fetches (`gateway.ts`) and a
// "Done when" check's GitHub checks (`github-checks.ts`), as its call would have it now.

/**
 * The token that reads GitHub's checks on `repo` for a Job's "Done when" (`github-checks.ts`): its GitHub tool's, as the gateway
 * would serve the repository now (`grantOf`: opened since the Job was last steered, ready, its tool's credential as checked at each
 * request); null when the Job never opened it, or opened it while public: read without any token, GitHub then refuses every request
 * once it isn't public any more, as the gateway would.
 */
export async function checksTokenOf(
  app: Pick<PlatformApp, "db" | "secrets">,
  runId: string,
  repo: { owner: string; name: string; key: string },
): Promise<{ token: string | null } | { refused: string }> {
  const [opened] = await app.db
    .select({
      ...{ toolId: jobRepositories.toolId, mark: jobRepositories.mark, agentId: runs.agentId },
      ...{ private: jobRepositories.private, pending: jobRepositories.pending },
    })
    .from(jobRepositories)
    .innerJoin(runs, eq(runs.id, jobRepositories.runId))
    .where(
      and(
        eq(jobRepositories.runId, runId),
        eq(jobRepositories.repository, repo.key),
        or(isNull(runs.steeredAt), gte(jobRepositories.openedAt, runs.steeredAt)),
      ),
    );
  if (!opened?.agentId || !opened.private) return { token: null };
  // Private, and its session not narrowed yet: nothing of it is read before it is.
  if (opened.pending) return { refused: "not ready" };
  const token = await credentialOf(app, { runId, agentId: opened.agentId }, { ...opened, repository: `${repo.owner}/${repo.name}` });
  return typeof token === "string" ? { token } : token;
}

/**
 * The credential of the tool that opened the repository, as its call would have it now: one of the Job's agent's tools still,
 * with the action on and no Never when rule refusing the repository, and its sign-in resolved for this Job (`signInFor`), private-account rules included: its token.
 */
export async function credentialOf(
  app: Pick<PlatformApp, "db" | "secrets">,
  job: Pick<JobIdentity, "runId" | "agentId">,
  { toolId, mark, repository }: { toolId: string; mark: string; repository: string },
): Promise<string | { refused: string }> {
  const [run] = await app.db
    .select({
      id: runs.id,
      workspaceId: runs.workspaceId,
      snapshot: runs.snapshot,
      remembered: runs.remembered,
      steeredAt: runs.steeredAt,
      steeredByConsult: runs.steeredByConsult,
    })
    .from(runs)
    .where(and(eq(runs.id, job.runId), eq(runs.agentId, job.agentId), inArray(runs.status, ["running", "waiting"])));
  if (!run) return { refused: "This Job has ended." };
  const tool = (await toolingOf(app.db, run, job.agentId)).httpTools.find((t) => t.id === toolId);
  if (!tool || tool.catalogId !== "github" || !tool.actions.some((a) => a.name === CHECKOUT_REPOSITORY))
    return { refused: "The tool that opened this repository isn't this Job's any more." };
  // A Never when rule set since it was opened refuses its fetches as it would a checkout.
  if (judgeCall(tool, CHECKOUT_REPOSITORY, { repository }).do === "refuse")
    return { refused: `A rule of this tool now refuses ${repository}: Dispand serves it no more to this Job.` };
  const chosen = await signInFor(app.db, tool, { runId: job.runId, agentId: job.agentId });
  if ("refused" in chosen || chosen.asks || chosen.mine) return { refused: "This Job may not use the tool's account." };
  // Checked at each request: another address, key or account since it was opened is one the Job hasn't been given.
  if (toolMark(app.secrets, chosen) !== mark)
    return { refused: "The tool's address or account changed since this Job opened the repository: call checkout_repository again." };
  let token: string | undefined;
  try {
    token = /^Bearer (\S+)$/.exec((await connectionTarget(app.db, app.secrets, chosen)).headers.authorization ?? "")?.[1];
  } catch {
    token = undefined;
  }
  if (!token) return { refused: "The tool has no token: add one on its page." };
  return token;
}
