import { and, eq, ne, or } from "drizzle-orm";
import type { Scope } from "../db/scope.ts";
import { runs, stagedPushes } from "../db/schema.ts";
import { overQuota } from "../data/files.ts";
import { recordAudit } from "../audit/record.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import type { PlatformApp } from "../platform/call.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { commandPaths } from "./check-files.ts";
import { grantOf, refuse, type Result } from "./gateway.ts";
import { hostTips, readAtMost, replacedRange } from "./host.ts";
import { GITHUB } from "./publish.ts";
import { mayReplace, pushesToDefault } from "./published.ts";
import { type Advertised, pushReport, readPush, receiveAdvertisement } from "./receive.ts";
import { inBodyRoom, inGitSlot, PUSH_LIMITS, stagePush, stagingStep } from "./stage.ts";

// The gateway's push path: `git push` from a Job's session reaches `git-receive-pack`, which stages it and sends nothing to the
// host (`docs/security/services.md`). The discovery lists the host's branches as they are, read with the tool's credential;
// the push names one branch, from the host's real tip, and is staged by the server's own git (`git/stage.ts`). Git prints the
// answer: the branch "staged", and what to call to publish it (`publish_branch`).

/** A branch name git takes, with no option, `..`, `@{`, or a part starting with `.`; the default branch and others are the host's. */
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\.)(?!\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

/** The default branch takes pushes only from an agent a person let push there (`agents.setPushDefaultBranch`); its card says so. */
const ON_DEFAULT = "that's the repository's default branch: push to a new branch, then open a pull request with publish_branch";

const TOO_LARGE = "The push is larger than 100 MiB: split the work into smaller pushes, and keep large files out of the branch.";

type Place = { host: string; repo: { owner: string; name: string; key: string }; remote: string; discovery: boolean; insecure: boolean };

/** Answers a push's discovery (`info/refs?service=git-receive-pack`) or the push itself (`git-receive-pack`). */
export async function servePush(
  request: Request,
  app: PlatformApp & { gitApi?: string },
  job: JobIdentity & { scope: Scope },
  { host, repo, remote, discovery, insecure }: Place,
): Promise<{ result: Result; response: Response }> {
  const no = (result: Result, status: number, text: string) => ({
    result,
    response: refuse(discovery ? "info/refs" : "git-receive-pack", status, text, "git-receive-pack"),
  });
  const grant = await grantOf(app, job, repo);
  if ("refused" in grant) return no(grant.result, 403, grant.refused);
  // The body first, within its own time and in room kept for it: a slow upload holds no slot. Then a slot for the host's
  // refs and the staging. The room is the length the push announces (the app takes none without), at most the largest.
  const largest = PUSH_LIMITS.packBytes + 1024 * 1024;
  const announced = discovery ? 0 : Math.min(Number(request.headers.get("content-length")) || largest, largest);
  const busy = () => no("busy", 503, "Dispand is busy with other pushes: try again in a minute.");
  const served = await inBodyRoom(job.workspaceId, announced, async () => {
    let body: Uint8Array | null = null;
    if (!discovery) {
      const read = await readAtMost(request, announced, AbortSignal.any([request.signal, AbortSignal.timeout(PUSH_LIMITS.uploadMs)])).catch(
        () => "cut" as const,
      );
      if (read === "cut") return no("cut", 408, "The push didn't arrive within 5 minutes: push fewer changes at once.");
      if (!read) return no("limit", 413, TOO_LARGE);
      body = read;
    }
    const staged = await inGitSlot(async () => {
      const tips = await hostTips(remote, grant.authorization, request.signal);
      if (tips === "refused") return no("host-refused", 403, `The tool's account can't read ${repo.owner}/${repo.name} on ${host}.`);
      if (tips === "failed") return no("host-failed", 502, `${host} didn't answer as expected: try again later.`);
      if (discovery)
        return {
          result: "ok" as Result,
          response: new Response(new Uint8Array(receiveAdvertisement(tips.refs)), {
            headers: { "content-type": "application/x-git-receive-pack-advertisement", "cache-control": "no-cache" },
          }),
        };
      return stage(body!, app, job, { host, repo, remote, insecure }, { grant, tips });
    });
    return staged ?? busy();
  });
  return served ?? busy();
}

async function stage(
  body: Uint8Array,
  app: PlatformApp & { gitApi?: string },
  job: JobIdentity & { scope: Scope },
  { host, repo, remote, insecure }: Omit<Place, "discovery">,
  { grant, tips }: { grant: { toolId: string; mark: string; authorization: string }; tips: Advertised },
): Promise<{ result: Result; response: Response }> {
  const no = (result: Result, status: number, text: string) => ({ result, response: refuse("git-receive-pack", status, text, "git-receive-pack") });
  const read = readPush(body);
  if (typeof read === "string") return no("refused", 400, read);
  // The room above is for the commands before the pack: the pack itself has the limit.
  if (read.pack.byteLength > PUSH_LIMITS.packBytes) return no("limit", 413, TOO_LARGE);
  const reported = (results: { ref: string; reason: string }[], say: string[] = []) =>
    new Response(new Uint8Array(pushReport(results, say)), {
      headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-store" },
    });
  const answer = (ref: string, reason: string, say: string[] = []) => ({
    result: (reason.startsWith("staged") ? "staged" : "refused") as Result,
    response: reported([{ ref, reason }], say),
  });
  if (read.commands.length !== 1)
    return { result: "refused", response: reported(read.commands.map((c) => ({ ref: c.ref, reason: "push one branch at a time" }))) };
  const [command] = read.commands as [(typeof read.commands)[number]];
  const branch = command.ref.startsWith("refs/heads/") ? command.ref.slice("refs/heads/".length) : null;
  if (!branch || !BRANCH.test(branch)) return answer(command.ref, "Dispand takes pushes to branches only, with a plain name");
  if (!command.newSha) return answer(command.ref, "Dispand doesn't delete branches");
  // No default branch told (an empty repository): the first branch pushed would become it, so none is staged.
  if (!tips.head) return answer(command.ref, "the repository has no default branch yet: Dispand pushes only beside one, so add a first commit on GitHub first");
  if (command.ref === tips.head && !(await pushesToDefault(app.db, job.agentId))) return answer(command.ref, ON_DEFAULT);
  // The host's real tip, never the one the push claims: what is approved lands only on it.
  const tip = tips.refs.get(command.ref) ?? null;
  if (command.oldSha !== tip)
    return answer(
      command.ref,
      tip
        ? `the branch on ${host} is at ${tip.slice(0, 7)}: fetch it, rebase onto it and push again`
        : `the branch isn't on ${host} any more: push it as a new branch`,
    );
  let step = "staging";
  // A branch Dispand published for this agent may be replaced by a rebased push, while it is still at what Dispand pushed; never the default one.
  const may = tip && command.ref !== tips.head ? await mayReplace(app.db, { toolId: grant.toolId, repository: repo.key, branch }, job.agentId, tip) : null;
  const range =
    may && "pullRequest" in may
      ? await replacedRange(
          app.gitApi ?? GITHUB.api,
          grant.authorization,
          repo,
          { pullRequest: may.pullRequest, fallback: tips.head.slice("refs/heads/".length), tip: tip! },
          AbortSignal.timeout(30_000),
        )
      : null;
  const replacing = range && { ...range, ontoTip: tips.refs.get(`refs/heads/${range.onto}`) ?? null };
  const notReplaced =
    may && "refused" in may
      ? may.refused
      : may && !range
        ? `${host} couldn't be read to compare the branch with what it replaces: try again later.`
        : undefined;
  try {
    const headTip = tips.head ? (tips.refs.get(tips.head) ?? null) : null;
    const staged = await stagePush({
      remote,
      authorization: grant.authorization,
      tip,
      defaultTip: headTip,
      advertised: [...tips.refs].filter(([ref]) => ref.startsWith("refs/heads/")).map(([ref, sha]) => ({ branch: ref.slice("refs/heads/".length), sha })),
      newSha: command.newSha,
      pack: read.pack,
      checkPaths: await checkPathsOf(app.db, job.runId),
      ...(replacing ? { replacing } : {}),
      ...(notReplaced ? { notReplaced } : {}),
      insecure,
    });
    if ("refused" in staged) return answer(command.ref, staged.refused.replace(/\.$/, ""));
    const id = newId("push");
    step = "files";
    await app.files.put(job.runId, id, staged.pack);
    step = "database";
    // Pushed again: the latest replaces what was staged for that branch, and its pack goes.
    const before = await app.db
      .transaction(async (tx) => {
        // The Job's row, locked: two pushes to two branches can't both pass the count below, nor both replace one staging.
        const [run] = await tx
          .select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId })
          .from(runs)
          .where(eq(runs.id, job.runId))
          .for("no key update");
        const others = await tx
          .select({ id: stagedPushes.id })
          .from(stagedPushes)
          .where(and(eq(stagedPushes.runId, job.runId), or(ne(stagedPushes.repository, repo.key), ne(stagedPushes.branch, branch))));
        if (!run || others.length >= PUSH_LIMITS.staged) return { many: true as const };
        const [had] = await tx
          .select({ id: stagedPushes.id })
          .from(stagedPushes)
          .where(and(eq(stagedPushes.runId, job.runId), eq(stagedPushes.repository, repo.key), eq(stagedPushes.branch, branch)));
        if (had) await tx.delete(stagedPushes).where(eq(stagedPushes.id, had.id));
        await tx.insert(stagedPushes).values({
          id,
          runId: job.runId,
          workspaceId: run.workspaceId,
          repository: repo.key,
          toolId: grant.toolId,
          mark: grant.mark,
          branch,
          oldSha: tip,
          newSha: command.newSha!,
          base: staged.base,
          summary: command.ref === tips.head ? { ...staged.summary, defaultBranch: true } : staged.summary,
          bytes: staged.pack.length,
        });
        // In the Audit with the change: ids and counts, never the repository, the branch or what the commits hold.
        await recordAudit(tx, {
          workspaceId: run.workspaceId,
          ownerId: run.ownerId,
          actor: { type: "job", runId: job.runId },
          agentId: run.agentId,
          jobId: job.runId,
          action: "tool.pushStaged",
          resource: { type: "tool", id: grant.toolId },
          details: {
            stagedPushId: id,
            ...(had ? { replacedPushId: had.id } : {}),
            commits: staged.summary.commitCount,
            files: staged.summary.fileCount,
            ...(staged.summary.replaces ? { replacesCommits: staged.summary.replaces.commits } : {}),
            ...(command.ref === tips.head ? { defaultBranch: true } : {}),
          },
        });
        return had?.id ?? null;
      })
      .catch(async (err: unknown) => {
        // Not kept: its pack goes with it. Past the organization's files limit, the agent is told so.
        await app.files.delete(job.runId, id);
        if (overQuota(err)) return { full: true as const };
        throw err;
      });
    step = "files";
    if (before && typeof before === "object") {
      // Past the count, the pack was kept and goes now; past the files limit, it went with the failed write.
      if ("many" in before) await app.files.delete(job.runId, id);
      return answer(
        command.ref,
        "many" in before
          ? `this Job has ${PUSH_LIMITS.staged} pushes waiting: publish or drop one first`
          : "this organization's files are at their limit (a setting of its owner): publish or drop a push, or free some files",
      );
    }
    if (before) await app.files.delete(job.runId, before);
    const { commitCount, fileCount } = staged.summary;
    return answer(command.ref, "staged: call publish_branch", [
      `Dispand staged ${commitCount} commit${commitCount === 1 ? "" : "s"} (${fileCount} file${fileCount === 1 ? "" : "s"} changed) for ${branch} of ${repo.owner}/${repo.name}. Nothing reached ${host}.`,
      `To push it, call publish_branch with repository ${repo.owner}/${repo.name}, branch ${branch} and staged ${id}, and a pull_request to open one.`,
    ]);
  } catch (err) {
    logError("git push not staged", err, { ref: job.runId, step: step === "staging" ? stagingStep(err) : step });
    return answer(command.ref, "Dispand couldn't stage the push: try again later");
  }
}

/** The paths the Job's own check command names, if it has one (`commandPaths`). */
async function checkPathsOf(db: PlatformApp["db"], runId: string): Promise<string[]> {
  const [run] = await db.select({ trigger: runs.trigger }).from(runs).where(eq(runs.id, runId));
  return commandPaths(run && "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes?.command : undefined);
}
