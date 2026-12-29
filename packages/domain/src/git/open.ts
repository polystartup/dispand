import { and, count, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { jobNarrowings, jobRepositories, runs } from "../db/schema.ts";
import { NARROWED_NOTE } from "./narrow.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { Work } from "../tools/sign-in-for.ts";

// `checkout_repository` (`git/actions.ts`): a call that ran, approved or allowed as any action, opens one repository for its
// Job's Git gateway (`git/gateway.ts`), with the tool it was called on. Only its visibility is read here: the clone it answers fetches the code.

/** How many repositories one Job may open. */
export const MAX_OPENED = 10;

/** GitHub's own rules: an owner of letters, digits and inner hyphens, up to 39; a name of letters, digits, `.`, `-` and `_`. */
const REPOSITORY = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/;
// The whole repository: a branch argument would read as a limit the gateway doesn't keep, as a fetch names any ref.
const Args = z.strictObject({ repository: z.string().max(200) });

/** `owner/name` as the gateway keys it, from what a call or a path names; null for anything else. */
export function repositoryKey(value: string): { owner: string; name: string; key: string } | null {
  const m = REPOSITORY.exec(value.replace(/\.git$/, ""));
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1]!, name: m[2]!, key: `${m[1]}/${m[2]}`.toLowerCase() };
}

const refusal = (text: string): ToolResult => ({ text, isError: true });

/**
 * Opens `args.repository` for the Job of `work` with the GitHub tool `toolId`, as its sign-in is now (`mark`), and answers the
 * command that clones it. One that isn't public (`isPublic`) is stored as private and pending first, so a stop from here on
 * leaves the Job narrowed; then its session is narrowed (`narrow`), and only once that holds does the gateway serve it.
 */
export async function openRepository(
  db: Db,
  {
    toolId,
    mark,
    isPublic,
    narrow,
  }: {
    toolId: string;
    mark: string;
    isPublic: (repo: { owner: string; name: string }) => Promise<boolean>;
    /** Null once the Job's session is narrowed (`narrowJob`), else why not; absent where nothing can narrow it. */
    narrow?: (runId: string) => Promise<string | null>;
  },
  work: Work,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!("runId" in work)) return refusal("Only a Job's session can check out a repository.");
  const parsed = Args.safeParse(args);
  if (!parsed.success) return refusal("Give `repository` alone, as owner/name: the Job checks out a branch with git after the clone.");
  // Without `.git`: a limit on the call reads the name the gateway serves, not another spelling of it.
  const repo = parsed.data.repository.endsWith(".git") ? null : repositoryKey(parsed.data.repository);
  if (!repo) return refusal("`repository` must be owner/name, such as octo-org/api, without .git.");
  const held = !(await isPublic(repo));
  if (held && !narrow) return refusal("Private repositories can't be checked out here: this Job's session can't have its internet access limited.");
  const opened = await db.transaction(async (tx) => {
    // The Job's row first: two calls at once count each other.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, work.runId)).for("no key update");
    const [had] = await tx
      .select({ n: count() })
      .from(jobRepositories)
      .where(and(eq(jobRepositories.runId, work.runId), eq(jobRepositories.repository, repo.key)));
    if (!had!.n) {
      const [all] = await tx.select({ n: count() }).from(jobRepositories).where(eq(jobRepositories.runId, work.runId));
      if (all!.n >= MAX_OPENED) return null;
    }
    // Opened again, with another of its GitHub tools, or after a steer: the latest one serves it, from now. Once private, it
    // stays so for the Job, whatever a later look says, and every opening of it narrows the session again.
    const [row] = await tx
      .insert(jobRepositories)
      .values({ runId: work.runId, repository: repo.key, toolId, mark, private: held, pending: held })
      .onConflictDoUpdate({
        target: [jobRepositories.runId, jobRepositories.repository],
        set: {
          toolId,
          mark,
          openedAt: sql`now()`,
          private: sql`${jobRepositories.private} or ${held}`,
          pending: sql`${jobRepositories.private} or ${held}`,
        },
      })
      .returning({ private: jobRepositories.private });
    // The Job's own record, which outlives the tool: every later start of its sessions is narrowed.
    if (row!.private) await tx.insert(jobNarrowings).values({ runId: work.runId }).onConflictDoNothing();
    return row!;
  });
  if (!opened) return refusal(`This Job has opened ${MAX_OPENED} repositories, the most one Job may open.`);
  if (opened.private && !narrow) return refusal("Private repositories can't be checked out here: this Job's session can't have its internet access limited.");
  if (opened.private) {
    const why = await narrow!(work.runId);
    // Left pending: the Job stays narrowed, and the gateway won't serve the repository until it is opened again.
    if (why) return refusal(why);
    await db.transaction(async (tx) => {
      await tx
        .update(jobRepositories)
        .set({ pending: false })
        .where(and(eq(jobRepositories.runId, work.runId), eq(jobRepositories.repository, repo.key)));
      await tx.update(jobNarrowings).set({ confirmed: true }).where(eq(jobNarrowings.runId, work.runId));
    });
  }
  const clone = `Opened ${repo.owner}/${repo.name}. Run: git clone --filter=blob:none https://github.com/${repo.owner}/${repo.name}.git`;
  return { text: opened.private ? `${clone}\n\n${NARROWED_NOTE}` : clone, isError: false };
}
