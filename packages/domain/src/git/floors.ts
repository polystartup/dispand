// What a GitHub catalog tool never does, whatever its permissions say: merge through its server's own action, which pins no
// reviewed commit and knows no merge queue (queue_merge does), or approve through its review actions, whose permission also
// covers comments: an approval is approve_pull_request's, a permission of its own (`approve.ts`). Its server's direct file writes, which change a branch with no push the
// approver sees first, start disabled instead (`catalog.ts`): a manager may turn them on.

/** The GitHub server's actions that write files straight to a branch: disabled on every GitHub tool until a manager turns one on. */
export const GITHUB_FILE_WRITES = ["create_or_update_file", "push_files", "delete_file"];

/** Why `action` of a tool of `catalogId` is refused before it goes out, as a message key; null when it may go. */
export function githubFloor(
  catalogId: string | null,
  action: string,
  args: Record<string, unknown>,
): "tools.call.githubMerge" | "tools.call.githubApprove" | null {
  if (catalogId !== "github") return null;
  if (action === "merge_pull_request") return "tools.call.githubMerge";
  // Any of its review actions, under any name it has had: an approval is the `event` it submits.
  if (typeof args.event === "string" && args.event.trim().toUpperCase() === "APPROVE") return "tools.call.githubApprove";
  return null;
}
