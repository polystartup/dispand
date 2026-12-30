import { z } from "zod";
import { meter } from "../telemetry/index.ts";
import type { ToolResult } from "../tools/mcp.ts";
import { repositoryKey } from "./open.ts";

// `approve_pull_request` (`git/actions.ts`): an approving review of a pull request, with the tool's account, on the commit the
// agent names (`commit_id`), so the approval is for what it looked at. A permission of its own, asking by default: the GitHub
// server's review actions still refuse an approval (`floors.ts`), so a Run given to them never approves. GitHub refuses an
// approval of one's own pull request, and its branch rules decide what an approval counts for.

const ApproveArgs = z.strictObject({
  repository: z.string().max(200),
  pull_request: z.number().int().positive().max(2_147_483_647),
  head: z.string().regex(/^[0-9a-f]{40}$/),
  body: z.string().max(65_536).optional(),
});

const counts = meter("git");
const counted = (result: string) => counts.counter("dispand.git.approvals").add(1, { "dispand.result": result });

/** Approves the pull request `args` name with the tool's token. */
export async function approvePullRequest(api: string, token: string | undefined, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const parsed = ApproveArgs.safeParse(args);
  const repo = parsed.success && !parsed.data.repository.endsWith(".git") ? repositoryKey(parsed.data.repository) : null;
  if (!parsed.success || !repo)
    return {
      text: "Give `repository` as owner/name, `pull_request` as its number, `head` as the full commit you reviewed, and an optional `body`.",
      isError: true,
    };
  if (!token) return { text: "The tool has no token: add one on its page.", isError: true };
  const { pull_request: number, head, body } = parsed.data;
  // To GitHub's own API (or a test's): a Semgrep SSRF false positive.
  // nosemgrep
  const answer = await fetch(`${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls/${number}/reviews`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "dispand" },
    body: JSON.stringify({ event: "APPROVE", commit_id: head, ...(body ? { body } : {}) }),
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  // GitHub took it or not, unread: the executor settles an answer it can't read as uncertain.
  if (answer.status >= 500) {
    counted("lost");
    return {
      text: `GitHub's answer was lost: whether #${number} is approved is unknown. Check on GitHub before approving again.`,
      isError: true,
      unanswered: true,
    };
  }
  if (answer.status !== 200) {
    const said = ((await answer.json().catch(() => null)) as { message?: unknown } | null)?.message;
    counted("refused");
    return { text: `GitHub didn't approve #${number} (${answer.status}): ${typeof said === "string" ? said.slice(0, 300) : "refused"}`, isError: true };
  }
  counted("approved");
  return { text: `Approved #${number} of ${repo.owner}/${repo.name} at ${head.slice(0, 7)}.`, isError: false };
}
