import { z } from "zod";
import { id, short, string } from "./bounds.ts";

// A "Done when" check a runner makes on a commit (protocol 66): the server names a public repository's branch and the command
// a manager set; the runner clones that branch's commit from the repository, anonymously, and runs the command on it apart
// from any session and any run folder, then says the commit it checked, the exit code and the end of the output.

/** The first version whose runners take `check.run`: the server asks an older one for no check, and its Job is told why. */
export const CHECK_PROTOCOL = 66;

/** A check's time limit in minutes: 1 to 120, 20 unless its trigger says. */
export const CHECK_MINUTES = { min: 1, max: 120, default: 20 } as const;
/** Characters of a check's command. */
export const MAX_CHECK_COMMAND = 2000;
/** The end of a check's output it reports, in characters. */
export const MAX_CHECK_OUTPUT = 16 * 1024;

/** A shell command a person set, on one line: run with `sh -c` in the copy's root. */
export const CheckCommand = string(MAX_CHECK_COMMAND)
  .trim()
  .min(1)
  .refine((c) => !/[\r\n]/.test(c), "one line");

/**
 * A public repository's https address, as anyone may clone it: no user, password, port, query or fragment. The runner
 * clones it with no credential, so a repository that isn't public gives no check.
 */
export const CheckRepository = string(300).refine((value) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      url.hostname.includes(".") &&
      /^\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}, "a public repository's https address, such as https://github.com/owner/name");

/**
 * A branch's name as git takes it, in a safe subset: no leading dash or `/`, no `..` or `//`, no trailing `/` or `.`, and
 * no part that starts with `.` or ends with `.lock`.
 */
export const CheckBranch = string(200).regex(/^(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!(?:.*\/)?\.)(?!.*\.lock(?:\/|$))[A-Za-z0-9._/-]+$/, "a branch's name");

/**
 * Runs a check on the branch's commit, cloned from the public repository (protocol 66), apart from any session: in a worker
 * of its own on a runner with a sandbox (public internet only, no model key, no secret of the workspace, no run folder).
 * Not numbered, not acked: a reply lost past its time limit fails its Job (`engine/runner-check.ts`).
 */
export const CheckRunMessage = z.object({
  type: z.literal("check.run"),
  requestId: id().min(1),
  repository: CheckRepository,
  branch: CheckBranch,
  command: CheckCommand,
  timeoutMs: z
    .int()
    .min(CHECK_MINUTES.min * 60_000)
    .max(CHECK_MINUTES.max * 60_000),
});
export type CheckRunMessage = z.infer<typeof CheckRunMessage>;

/**
 * The reply to `check.run`: the commit it checked, and the command's exit code (`timedOut`: stopped at its limit), with the
 * end of its output; or why it couldn't run (`error`, in English, for the person), which is nobody's failure.
 */
export const CheckRanMessage = z
  .object({
    type: z.literal("check.ran"),
    requestId: id().min(1),
    // SHA-1's 40 hex digits, or a SHA-256 repository's 64.
    sha: string(64)
      .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
    exitCode: z.int().min(0).max(255).optional(),
    timedOut: z.boolean().optional(),
    output: string(MAX_CHECK_OUTPUT).optional(),
    durationMs: z.int().min(0).max(86_400_000),
    error: short().min(1).optional(),
  })
  .refine((m) => (m.error === undefined) === (m.sha !== undefined && (m.exitCode !== undefined || m.timedOut === true)), "a result or an error");
export type CheckRanMessage = z.infer<typeof CheckRanMessage>;
