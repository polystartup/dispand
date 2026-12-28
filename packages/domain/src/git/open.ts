import { and, count, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { jobRepositories, runs } from "../db/schema.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";

// `checkout_repository` (`git/actions.ts`): a call that ran, approved or allowed as any action, opens one repository for its
// Job's Git gateway (`git/gateway.ts`), with the tool it was called on. Nothing reaches the host here: the clone it answers does.

/** How many repositories one Job may open. */
export const MAX_OPENED = 10;

/** GitHub's own rules: an owner of letters, digits and inner hyphens, up to 39; a name of letters, digits, `.`, `-` and `_`. */
const REPOSITORY = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/;
/** A branch or tag as git takes it on a command line: no option, no `..`, no space or shell character. */
const REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

const Args = z.strictObject({ repository: z.string().max(200), ref: z.string().max(200).optional() });

/** `owner/name` as the gateway keys it, from what a call or a path names; null for anything else. */
export function repositoryKey(value: string): { owner: string; name: string; key: string } | null {
  const m = REPOSITORY.exec(value.replace(/\.git$/, ""));
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1]!, name: m[2]!, key: `${m[1]}/${m[2]}`.toLowerCase() };
}

const refusal = (text: string): ToolResult => ({ text, isError: true });

/** Opens `args.repository` for the Job of `work` with the GitHub tool `toolId`, as its sign-in is now (`mark`), and answers the command that clones it. */
export async function openRepository(
  db: Db,
  { toolId, mark }: { toolId: string; mark: string },
  work: Work,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!("runId" in work)) return refusal("Only a Job's session can check out a repository.");
  const parsed = Args.safeParse(args);
  if (!parsed.success) return refusal("Give `repository` as owner/name, and `ref` only as a branch or tag name.");
  // Without `.git`: a limit on the call reads the name the gateway serves, not another spelling of it.
  const repo = parsed.data.repository.endsWith(".git") ? null : repositoryKey(parsed.data.repository);
  if (!repo) return refusal("`repository` must be owner/name, such as octo-org/api, without .git.");
  const ref = parsed.data.ref;
  if (ref !== undefined && !REF.test(ref)) return refusal("`ref` must be a branch or tag name.");
  const opened = await db.transaction(async (tx) => {
    // The Job's row first: two calls at once count each other.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, work.runId)).for("no key update");
    const [had] = await tx
      .select({ n: count() })
      .from(jobRepositories)
      .where(and(eq(jobRepositories.runId, work.runId), eq(jobRepositories.repository, repo.key)));
    if (!had!.n) {
      const [all] = await tx.select({ n: count() }).from(jobRepositories).where(eq(jobRepositories.runId, work.runId));
      if (all!.n >= MAX_OPENED) return false;
    }
    // Opened again, with another of its GitHub tools, or after a steer: the latest one serves it, from now.
    await tx
      .insert(jobRepositories)
      .values({ runId: work.runId, repository: repo.key, toolId, mark })
      .onConflictDoUpdate({ target: [jobRepositories.runId, jobRepositories.repository], set: { toolId, mark, openedAt: sql`now()` } });
    return true;
  });
  if (!opened) return refusal(`This Job has opened ${MAX_OPENED} repositories, the most one Job may open.`);
  const branch = ref ? ` --branch ${ref}` : "";
  return {
    text: `Opened ${repo.owner}/${repo.name}. Run: git clone --filter=blob:none${branch} https://github.com/${repo.owner}/${repo.name}.git`,
    isError: false,
  };
}
