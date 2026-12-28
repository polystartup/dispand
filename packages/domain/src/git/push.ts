import { and, count, eq, ne, or } from "drizzle-orm";
import type { Scope } from "../db/scope.ts";
import { stagedPushes } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import type { PlatformApp } from "../platform/call.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { grantOf, refuse, type Result } from "./gateway.ts";
import { hostTips, readAtMost } from "./host.ts";
import { type Advertised, pushReport, readPush, receiveAdvertisement } from "./receive.ts";
import { PUSH_LIMITS, stagePush } from "./stage.ts";

// The gateway's push path: `git push` from a Job's session reaches `git-receive-pack`, which stages it and sends nothing to the
// host (`docs/security/services.md`). The discovery lists the host's branches as they are, read with the tool's credential;
// the push names one branch, from the host's real tip, and is staged by the server's own git (`git/stage.ts`). Git prints the
// answer: the branch "staged", and what to call to publish it (`publish_branch`).

/** A branch name git takes, with no option, `..`, `@{`, or a part starting with `.`; the default branch and others are the host's. */
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\.)(?!\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;
/** Stagings at once, for the install: each runs git on up to 100 MiB. */
const STAGING_AT_ONCE = 2;
let staging = 0;

type Place = { host: string; repo: { owner: string; name: string; key: string }; remote: string; discovery: boolean; insecure: boolean };

/** Answers a push's discovery (`info/refs?service=git-receive-pack`) or the push itself (`git-receive-pack`). */
export async function servePush(
  request: Request,
  app: PlatformApp,
  job: JobIdentity & { scope: Scope },
  { host, repo, remote, discovery, insecure }: Place,
): Promise<{ result: Result; response: Response }> {
  const no = (result: Result, status: number, text: string) => ({
    result,
    response: refuse(discovery ? "info/refs" : "git-receive-pack", status, text, "git-receive-pack"),
  });
  const grant = await grantOf(app, job, repo);
  if ("refused" in grant) return no(grant.result, 403, grant.refused);
  const tips = await hostTips(remote, grant.authorization, request.signal);
  if (tips === "refused") return no("host-refused", 403, `The tool's account can't read ${repo.owner}/${repo.name} on ${host}.`);
  if (tips === "failed") return no("host-failed", 502, `${host} didn't answer as expected: try again later.`);
  if (discovery)
    return {
      result: "ok",
      response: new Response(new Uint8Array(receiveAdvertisement(tips.refs)), {
        headers: { "content-type": "application/x-git-receive-pack-advertisement", "cache-control": "no-cache" },
      }),
    };

  // A slot before the body is read: what stagings hold at once stays bounded, its body included.
  if (staging >= STAGING_AT_ONCE) return no("busy", 503, "Dispand is busy staging other pushes: try again in a minute.");
  staging++;
  try {
    return await stage(request, app, job, { host, repo, remote, insecure }, { grant, tips });
  } finally {
    staging--;
  }
}

async function stage(
  request: Request,
  app: PlatformApp,
  job: JobIdentity & { scope: Scope },
  { host, repo, remote, insecure }: Omit<Place, "discovery">,
  { grant, tips }: { grant: { toolId: string; authorization: string }; tips: Advertised },
): Promise<{ result: Result; response: Response }> {
  const no = (result: Result, status: number, text: string) => ({ result, response: refuse("git-receive-pack", status, text, "git-receive-pack") });
  const body = await readAtMost(request, PUSH_LIMITS.packBytes + 1024 * 1024);
  if (!body) return no("limit", 413, "The push is larger than 100 MiB: split the work into smaller pushes, and keep large files out of the branch.");
  const read = readPush(body);
  if (typeof read === "string") return no("refused", 400, read);
  // The room above is for the commands before the pack: the pack itself has the limit.
  if (read.pack.byteLength > PUSH_LIMITS.packBytes)
    return no("limit", 413, "The push is larger than 100 MiB: split the work into smaller pushes, and keep large files out of the branch.");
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
  if (tips.head && command.ref === tips.head)
    return answer(command.ref, "that's the repository's default branch: push to a new branch, then open a pull request with publish_branch");
  // The host's real tip, never the one the push claims: what is approved lands only on it.
  const tip = tips.refs.get(command.ref) ?? null;
  if (command.oldSha !== tip)
    return answer(
      command.ref,
      tip
        ? `the branch on ${host} is at ${tip.slice(0, 7)}: fetch it, rebase onto it and push again`
        : `the branch isn't on ${host} any more: push it as a new branch`,
    );
  const [others] = await app.db
    .select({ n: count() })
    .from(stagedPushes)
    .where(and(eq(stagedPushes.runId, job.runId), or(ne(stagedPushes.repository, repo.key), ne(stagedPushes.branch, branch))));
  if (others!.n >= PUSH_LIMITS.staged) return answer(command.ref, `this Job has ${PUSH_LIMITS.staged} pushes waiting: publish or drop one first`);
  try {
    const headTip = tips.head ? (tips.refs.get(tips.head) ?? null) : null;
    const staged = await stagePush({ remote, authorization: grant.authorization, tip, defaultTip: headTip, newSha: command.newSha, pack: read.pack, insecure });
    if ("refused" in staged) return answer(command.ref, staged.refused.replace(/\.$/, ""));
    const id = newId("push");
    await app.files.put(job.runId, id, staged.pack);
    // Pushed again: the latest replaces what was staged for that branch, and its pack goes.
    const before = await app.db.transaction(async (tx) => {
      const [had] = await tx
        .select({ id: stagedPushes.id })
        .from(stagedPushes)
        .where(and(eq(stagedPushes.runId, job.runId), eq(stagedPushes.repository, repo.key), eq(stagedPushes.branch, branch)))
        .for("update");
      if (had) await tx.delete(stagedPushes).where(eq(stagedPushes.id, had.id));
      await tx.insert(stagedPushes).values({
        id,
        runId: job.runId,
        repository: repo.key,
        toolId: grant.toolId,
        branch,
        oldSha: tip,
        newSha: command.newSha!,
        base: staged.base,
        summary: staged.summary,
        bytes: staged.pack.length,
      });
      return had?.id;
    });
    if (before) await app.files.delete(job.runId, before);
    const { commitCount, fileCount } = staged.summary;
    return answer(command.ref, "staged: call publish_branch", [
      `Dispand staged ${commitCount} commit${commitCount === 1 ? "" : "s"} (${fileCount} file${fileCount === 1 ? "" : "s"} changed) for ${branch} of ${repo.owner}/${repo.name}. Nothing reached ${host}.`,
      `To push it, call publish_branch with repository ${repo.owner}/${repo.name}, branch ${branch} and commit ${command.newSha}, and a pull_request to open one.`,
    ]);
  } catch (err) {
    logError("git push not staged", err, { ref: job.runId });
    return answer(command.ref, "Dispand couldn't stage the push: try again later");
  }
}
