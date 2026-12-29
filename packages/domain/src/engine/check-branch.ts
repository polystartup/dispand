import type { JobProof, JobPublishedProof } from "../db/schema.ts";
import { githubRepository } from "../git/check-token.ts";
import type { PassesCheck } from "../triggers/model.ts";

// Which branch a "Done when" check runs on (`runner-check.ts`): the trigger's own, or, set to "the branch the Job publishes"
// (`passes.published`), the one the Job's own `publish_branch` last recorded in its proof (`git/published.ts`), on exactly that
// commit: never a branch its agent names in a message. The runner clones the branch; a commit there that isn't the one
// recorded checks nothing (`CHECK_MOVED`). A stack published together has no single branch to check (`CHECK_STACK`).

/** A check of the branch the Job publishes, in a Job that published none of the check's repository. */
export const CHECK_NOT_PUBLISHED = "The check couldn't run: this Job published no branch.";
/** A check of the branch the Job publishes that found another commit there than the one the Job published. */
export const CHECK_MOVED = "The check couldn't run: the branch isn't at the commit this Job published any more.";
/**
 * A check of the branch the Job publishes, in a Job whose last publication was a stack: nothing confirms its top holds the
 * branches below it, so no one branch is proof for them.
 */
export const CHECK_STACK =
  "The check couldn't run: this Job published several branches together, so no single one can stand for them. Name a branch in the check, or accept the Job without proof.";

/**
 * The branch a check of `passes` runs on, and the commit it must find there (null: its tip, whatever it is); or why it can't run,
 * when it checks the branch the Job publishes and the Job's last publication of its repository is none or a stack. Read as the
 * check is recorded, which keeps the commit.
 */
export function checkTarget(passes: PassesCheck, proof: JobProof[] | null): { branch: string; sha: string | null } | { refused: string } {
  if (!passes.published) return { branch: passes.branch ?? "", sha: null };
  const key = githubRepository(passes.repository)?.key;
  // What an imported workspace's file says was pushed, this install never saw.
  const mine = (proof ?? []).filter((p): p is JobPublishedProof => p.kind === "published" && !p.imported && p.repository === key);
  const last = mine.at(-1);
  if (!last) return { refused: CHECK_NOT_PUBLISHED };
  // One publication's branches share its time (`recordPublished`).
  if (mine.filter((p) => p.at === last.at).length > 1) return { refused: CHECK_STACK };
  return { branch: last.branch, sha: last.sha };
}
