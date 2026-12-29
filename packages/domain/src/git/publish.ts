import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { stagedPushes } from "../db/schema.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";
import { repositoryKey } from "./open.ts";
import { hostTips } from "./host.ts";
import { recordPublished, recordPullRequest } from "./published.ts";
import { inGitSlot, publishPack } from "./stage.ts";

// `publish_branch` (`git/actions.ts`): a call that ran, approved or allowed as any action, sends what the Job's push staged
// (`git/push.ts`) to the host with the tool it was called on, guarded by the branch's tip when it was staged, then opens the
// pull request it asks for. One call, so one approval covers the push and its pull request.

/** Where a host's git and API are. Tests only give their own. */
export type GitPlaces = { git: string; api: string };
export const GITHUB: GitPlaces = { git: "https://github.com", api: "https://api.github.com" };

/** What a call takes; its Approval's card reads the same (`publishCard`). */
export const PublishArgs = z.strictObject({
  repository: z.string().max(200),
  branch: z.string().min(1).max(200),
  staged: z.string().regex(/^push_[0-9A-Z]{26}$/),
  pull_request: z
    .strictObject({
      base: z.string().min(1).max(200),
      title: z.string().min(1).max(256),
      body: z.string().max(65_536).optional(),
      draft: z.boolean().optional(),
    })
    .optional(),
});

const refusal = (text: string): ToolResult => ({ text, isError: true });

/** Publishes the push the Job of `work` staged for `args.branch`, with the GitHub tool `toolId` and its token. */
export async function publishBranch(
  deps: { db: Db; files?: FileStore; places?: GitPlaces },
  { toolId, mark, token }: { toolId: string; mark: string; token: string | undefined },
  work: Work,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (!("runId" in work)) return refusal("Only a Job's session can publish a branch.");
  const files = deps.files;
  if (!files) return refusal("Publishing a branch isn't available here.");
  const parsed = PublishArgs.safeParse(args);
  if (!parsed.success)
    return refusal(
      "Give `repository` as owner/name, `branch` as the Job pushed it and `staged` as its push's answer named it; `pull_request` needs `base` and `title`.",
    );
  // Without `.git`: a limit on the call reads the name that is written to, not another spelling of it.
  const repo = parsed.data.repository.endsWith(".git") ? null : repositoryKey(parsed.data.repository);
  if (!repo) return refusal("`repository` must be owner/name, such as octo-org/api, without .git.");
  const { branch, staged: stagedId, pull_request: pr } = parsed.data;
  // The staging the call names, as approved: rows are never changed, a push again is a new one, so this is exactly what was staged.
  const [staged] = await deps.db
    .select()
    .from(stagedPushes)
    .where(and(eq(stagedPushes.id, stagedId), eq(stagedPushes.runId, work.runId), eq(stagedPushes.repository, repo.key), eq(stagedPushes.branch, branch)));
  if (!staged)
    return refusal(
      `${stagedId} isn't staged for ${branch} of ${repo.owner}/${repo.name} (published, or pushed again since): push it with git, then call publish_branch with what its answer names.`,
    );
  // The credential that read the tips it builds on: another tool is another account, which this approval didn't cover.
  if (staged.toolId !== toolId) return refusal("This push was staged through another GitHub tool: call publish_branch on that one, or push again.");
  // Its credential changed since (another token, account or sign-in): what was staged with one account isn't published with another.
  if (staged.mark !== mark)
    return refusal("The tool's credential changed since this push was staged: push it again, then call publish_branch with what its answer names.");
  if (!token) return refusal("The tool has no token: add one on its page.");
  // A slot before the pack is read: what publications and stagings hold at once stays bounded.
  const done = await inGitSlot(() => send({ ...deps, files }, { staged, token, repo, branch, pr }, signal));
  return done ?? refusal("Dispand is busy with other pushes: try again in a minute.");
}

async function send(
  deps: { db: Db; files: FileStore; places?: GitPlaces },
  {
    staged,
    token,
    repo,
    branch,
    pr,
  }: {
    staged: typeof stagedPushes.$inferSelect;
    token: string;
    repo: { owner: string; name: string };
    branch: string;
    pr: z.infer<typeof PublishArgs>["pull_request"];
  },
  signal: AbortSignal,
): Promise<ToolResult> {
  const pack = await deps.files.read(staged.runId, staged.id);
  if (!pack) return refusal("The staged push is gone: push it again.");
  const places = deps.places ?? GITHUB;
  const remote = `${places.git}/${repo.owner}/${repo.name}.git`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  // Read again now: the branch may have become the default one since it was staged.
  const tips = await hostTips(remote, authorization, signal);
  if (typeof tips === "string") return refusal("GitHub couldn't be read: try again later.");
  if (!tips.head) return refusal("The repository has no default branch any more (emptied, or none told): Dispand pushes only beside one.");
  if (tips.head === `refs/heads/${branch}`) return refusal(`${branch} is now the repository's default branch: Dispand doesn't push to it.`);
  const sent = await publishPack({
    remote,
    authorization,
    insecure: !!deps.places,
    branch,
    oldSha: staged.oldSha,
    base: staged.base,
    newSha: staged.newSha,
    pack,
    signal,
  });
  if ("refused" in sent) return { ...refusal(sent.refused), ...(sent.lost ? { unanswered: true as const } : {}) };
  // Landed: what was staged is done with.
  await recordPublished(deps.db, staged);
  await deps.files.delete(staged.runId, staged.id);
  const n = staged.summary.commitCount;
  const pushed = `Pushed ${n} commit${n === 1 ? "" : "s"} to ${branch} of ${repo.owner}/${repo.name}: https://github.com/${repo.owner}/${repo.name}/tree/${branch}`;
  if (!pr) return { text: `${pushed}.`, isError: false };
  if (signal.aborted) return { text: `${pushed}; the call was stopped before the pull request opened.`, isError: true };
  const opened = await openPullRequest(places.api, token, repo, { head: branch, ...pr }, signal);
  if ("number" in opened) await recordPullRequest(deps.db, staged, opened.number);
  return publishedText(pushed, opened);
}

/** What the agent is told once the branch landed: the pull request, or why not; one whose answer was lost is uncertain, never failed. */
export function publishedText(pushed: string, opened: Awaited<ReturnType<typeof openPullRequest>>): ToolResult {
  if ("url" in opened) return { text: `${pushed}. Opened pull request #${opened.number}: ${opened.url}`, isError: false };
  if (opened.lost)
    return {
      text: `${pushed}, but ${opened.error} Whether the pull request opened is unknown: check on GitHub before asking again.`,
      isError: true,
      unanswered: true,
    };
  return { text: `${pushed}, but the pull request wasn't opened: ${opened.error}`, isError: true };
}

/** Opens a pull request through GitHub's REST API: its number and address, or why not, in a few words. */
export async function openPullRequest(
  api: string,
  token: string,
  repo: { owner: string; name: string },
  pr: { head: string; base: string; title: string; body?: string; draft?: boolean },
  signal: AbortSignal,
): Promise<{ number: number; url: string } | { error: string; lost?: true }> {
  try {
    // To GitHub's own API (or a test's), with the repository's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "dispand" },
      body: JSON.stringify({ title: pr.title, head: pr.head, base: pr.base, body: pr.body ?? "", draft: pr.draft ?? false }),
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const body = (await answer.json().catch(() => null)) as { number?: unknown; html_url?: unknown; message?: unknown } | null;
    if (answer.status === 201 && typeof body?.number === "number" && typeof body.html_url === "string") return { number: body.number, url: body.html_url };
    if (answer.status === 422) return { error: "GitHub refused it (a pull request from this branch may exist already, or the base branch doesn't)." };
    if (answer.status === 401 || answer.status === 403 || answer.status === 404)
      return { error: "the tool's account can't open pull requests on this repository." };
    // A 201 whose answer can't be read, or a server error: it may have opened.
    if (answer.status === 201) return { error: "GitHub's answer couldn't be read.", lost: true };
    if (answer.status >= 500) return { error: `GitHub answered ${answer.status}.`, lost: true };
    return { error: `GitHub answered ${answer.status}.` };
  } catch {
    // Sent, maybe taken: whether it opened is unknown.
    return { error: "GitHub couldn't be reached.", lost: true };
  }
}
