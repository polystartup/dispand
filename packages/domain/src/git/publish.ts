import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { runs, stagedPushes } from "../db/schema.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";
import { repositoryKey } from "./open.ts";
import { hostTips } from "./host.ts";
import { openedPullRequest, pushLanded } from "./look.ts";
import { confirmPublished, pushesToDefault, recordPublished, recordPullRequest } from "./published.ts";
import { inGitSlot, publishPack, PUSH_LIMITS } from "./stage.ts";

// `publish_branch` (`git/actions.ts`): a call that ran, approved or allowed as any action, sends what the Job's push staged
// (`git/push.ts`) to the host with the tool it was called on, guarded by the branch's tip when it was staged, then opens the
// pull request it asks for. One call, so one approval covers the push and its pull request.

/** Where a host's git and API are. Tests only give their own. */
export type GitPlaces = { git: string; api: string };
export const GITHUB: GitPlaces = { git: "https://github.com", api: "https://api.github.com" };

const PullRequest = z.strictObject({
  base: z.string().min(1).max(200),
  title: z.string().min(1).max(256),
  body: z.string().max(65_536).optional(),
  draft: z.boolean().optional(),
});
const Staged = z.string().regex(/^push_[0-9A-Z]{26}$/);
const Branch = z.string().min(1).max(200);

/** What a call takes, one staged push or a stack of them, bottom first; its Approval's card reads the same (`publishCard`). */
export const PublishArgs = z.union([
  z.strictObject({ repository: z.string().max(200), branch: Branch, staged: Staged, pull_request: PullRequest.optional() }),
  z.strictObject({
    repository: z.string().max(200),
    stack: z
      .array(z.strictObject({ branch: Branch, staged: Staged, pull_request: PullRequest.partial({ base: true }).optional() }))
      .min(2)
      .max(PUSH_LIMITS.staged),
  }),
]);

/** One branch of a call, with the pull request it opens. */
export type Layer = { branch: string; staged: string; pull_request?: z.infer<typeof PullRequest> };

/**
 * A call's branches, bottom first: one, or a stack's, whose pull requests above the bottom go against the branch below. A
 * string says why the call can't be what it asks.
 */
export function publishLayers(args: unknown): { repository: string; layers: Layer[]; stack: boolean } | string {
  const parsed = PublishArgs.safeParse(args);
  if (!parsed.success)
    return "Give `repository` as owner/name, and `branch` as the Job pushed it with `staged` as its push's answer named it, or `stack` as a list of them, bottom first; `pull_request` needs `base` and `title`.";
  const a = parsed.data;
  if (!("stack" in a)) return { repository: a.repository, layers: [a], stack: false };
  const layers: Layer[] = [];
  for (const [i, { pull_request: pr, ...layer }] of a.stack.entries()) {
    const below = a.stack[i - 1]?.branch;
    if (a.stack.some((other, j) => j !== i && (other.branch === layer.branch || other.staged === layer.staged)))
      return "Each branch of `stack` appears once, with its own staged push.";
    if (pr && below && pr.base !== undefined && pr.base !== below)
      return `In a stack, the pull request of ${layer.branch} goes against the branch below it, ${below}: leave out its \`base\`.`;
    const base = below ?? pr?.base;
    if (pr && !base) return "The bottom branch's `pull_request` needs `base`.";
    layers.push({ ...layer, ...(pr && base ? { pull_request: { ...pr, base } } : {}) });
  }
  return { repository: a.repository, layers, stack: true };
}

const refusal = (text: string): ToolResult => ({ text, isError: true });

/** Publishes the pushes the Job of `work` staged for the call's branches, with the GitHub tool `toolId` and its token. */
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
  const call = publishLayers(args);
  if (typeof call === "string") return refusal(call);
  // Without `.git`: a limit on the call reads the name that is written to, not another spelling of it.
  const repo = call.repository.endsWith(".git") ? null : repositoryKey(call.repository);
  if (!repo) return refusal("`repository` must be owner/name, such as octo-org/api, without .git.");
  const rows: (typeof stagedPushes.$inferSelect)[] = [];
  for (const { branch, staged: stagedId } of call.layers) {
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
    // The default branch is pushed to alone: no pull request from it, no stack built on it.
    if (staged.summary.defaultBranch && call.stack)
      return refusal(`${branch} was staged for the default branch, which isn't published in a stack: publish it alone.`);
    if (staged.summary.defaultBranch && call.layers[0]!.pull_request)
      return refusal(`${branch} was staged for the default branch: publish it without \`pull_request\`.`);
    rows.push(staged);
  }
  if (!token) return refusal("The tool has no token: add one on its page.");
  // A slot before the packs are read: what publications and stagings hold at once stays bounded.
  const layers = call.layers.map((l, i) => ({ staged: rows[i]!, pr: l.pull_request }));
  const done = await inGitSlot(() => send({ ...deps, files }, { layers, token, repo, stack: call.stack }, signal));
  return done ?? refusal("Dispand is busy with other pushes: try again in a minute.");
}

async function send(
  deps: { db: Db; files: FileStore; places?: GitPlaces },
  {
    layers,
    token,
    repo,
    stack,
  }: {
    layers: { staged: typeof stagedPushes.$inferSelect; pr: Layer["pull_request"] }[];
    token: string;
    repo: { owner: string; name: string };
    stack: boolean;
  },
  signal: AbortSignal,
): Promise<ToolResult> {
  // Each pack read only as it is indexed: a stack never holds them all at once.
  const branches = layers.map(({ staged }) => ({
    branch: staged.branch,
    oldSha: staged.oldSha,
    base: staged.base,
    newSha: staged.newSha,
    pack: () => deps.files.read(staged.runId, staged.id),
  }));
  const places = deps.places ?? GITHUB;
  const remote = `${places.git}/${repo.owner}/${repo.name}.git`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  // Read again now: a branch may have become the default one since it was staged.
  const tips = await hostTips(remote, authorization, signal);
  if (typeof tips === "string") return refusal("GitHub couldn't be read: try again later.");
  if (!tips.head) return refusal("The repository has no default branch any more (emptied, or none told): Dispand pushes only beside one.");
  // The default branch only as staged for it (its card said so), by an agent a person still lets push there.
  const onDefault = layers.find(({ staged }) => tips.head === `refs/heads/${staged.branch}`)?.staged;
  if (onDefault && !onDefault.summary.defaultBranch)
    return refusal(`${onDefault.branch} is now the repository's default branch: push again to stage it for that branch.`);
  if (onDefault) {
    const [run] = await deps.db.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, onDefault.runId));
    if (!(await pushesToDefault(deps.db, run?.agentId ?? null)))
      return refusal(`This agent may no longer push to ${onDefault.branch}, the repository's default branch: a person turned that off on its page.`);
  }
  const sent = await publishPack({ remote, authorization, insecure: !!deps.places, branches, signal });
  // Its answer lost: GitHub's branches say whether it landed (each at its commit, which confirms it); what they don't prove stays uncertain.
  const recovered = "refused" in sent && sent.lost ? await pushLanded(remote, authorization, branches) : null;
  if (recovered === "unknown") return { ...refusal((sent as { refused: string }).refused), unanswered: true };
  if ("refused" in sent && !sent.lost) return refusal(sent.refused);
  // Landed: what was staged is done with, recorded at once, with its Job's proof (a later publication of a branch is recorded after it).
  const at = new Date().toISOString();
  await recordPublished(
    deps.db,
    layers.map((l) => l.staged),
    at,
  );
  for (const { staged } of layers) await deps.files.delete(staged.runId, staged.id);
  // Then read back from the host: its checks are about the commit the host says each branch has. A lost answer's
  // recovery read it already, every branch at its commit.
  const after = recovered === "landed" ? null : signal.aborted ? "failed" : await hostTips(remote, authorization, signal);
  if (after === null)
    await confirmPublished(
      deps.db,
      layers[0]!.staged.runId,
      at,
      layers.map(({ staged }) => ({ repository: staged.repository, branch: staged.branch, sha: staged.newSha })),
    );
  else if (typeof after !== "string")
    await confirmPublished(
      deps.db,
      layers[0]!.staged.runId,
      at,
      layers
        .filter(({ staged }) => after.refs.get(`refs/heads/${staged.branch}`) === staged.newSha)
        .map(({ staged }) => ({ repository: staged.repository, branch: staged.branch, sha: staged.newSha })),
    );
  // A pull request whose opening answer was lost is looked for: listed as this call's, it opened; else it stays uncertain.
  const open = async ({ branch: head, newSha: sha }: typeof stagedPushes.$inferSelect, pr: NonNullable<Layer["pull_request"]>) => {
    const since = new Date();
    const opened = await openPullRequest(places.api, token, repo, { head, ...pr }, signal);
    if ("number" in opened || !opened.lost) return opened;
    const look = await openedPullRequest(places.api, token, repo, { head, sha, base: pr.base, title: pr.title }, since);
    return look === "unknown" ? opened : look;
  };
  const pushedTo = (staged: typeof stagedPushes.$inferSelect) => {
    const n = staged.summary.commitCount;
    return `Pushed ${n} commit${n === 1 ? "" : "s"} to ${staged.branch} of ${repo.owner}/${repo.name}: https://github.com/${repo.owner}/${repo.name}/tree/${staged.branch}`;
  };
  if (!stack) {
    const [{ staged, pr }] = layers as [(typeof layers)[0]];
    const pushed = pushedTo(staged);
    if (!pr) return { text: `${pushed}.`, isError: false };
    if (signal.aborted) return { text: `${pushed}; the call was stopped before the pull request opened.`, isError: true };
    const opened = await open(staged, pr);
    if ("number" in opened) await recordPullRequest(deps.db, staged, opened.number);
    return publishedText(pushed, opened);
  }
  // A stack's pull requests, bottom first: one that doesn't open leaves those above it unopened, the branches pushed.
  const lines = layers.map(({ staged }) => `${pushedTo(staged)}.`);
  for (const [i, { staged, pr }] of layers.entries()) {
    if (!pr) continue;
    const rest = layers
      .slice(i)
      .filter((l) => l.pr)
      .map((l) => l.staged.branch);
    const unopened = `Not opened: the pull requests of ${rest.join(", ")}.`;
    if (signal.aborted)
      return { text: [...lines, `The call was stopped before the pull request of ${staged.branch} opened.`, unopened].join("\n"), isError: true };
    const opened = await open(staged, pr);
    if ("number" in opened) {
      await recordPullRequest(deps.db, staged, opened.number);
      lines.push(`Opened pull request #${opened.number} from ${staged.branch}: ${opened.url}`);
      continue;
    }
    const why = opened.lost
      ? `${opened.error} Whether the pull request of ${staged.branch} opened is unknown: check on GitHub before asking again.`
      : `The pull request of ${staged.branch} wasn't opened: ${opened.error}`;
    return {
      text: [...lines, why, ...(rest.length > 1 ? [`Not opened: the pull requests of ${rest.slice(1).join(", ")}.`] : [])].join("\n"),
      isError: true,
      ...(opened.lost ? { unanswered: true as const } : {}),
    };
  }
  return { text: lines.join("\n"), isError: false };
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
