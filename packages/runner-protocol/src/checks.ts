import { z } from "zod";
import { id, short, string } from "./bounds.ts";

// A "Done when" check a runner makes on a commit (protocol 66): the server names a repository's branch and the command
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
}, "a repository's https address, such as https://github.com/owner/name");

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
  /**
   * Through Dispand's Git gateway (protocol 68), for a Job that holds private code: the check's own token, which the runner's
   * supervisor adds to the clone's requests and the worker never sees, and the only names its worker may reach (`narrow`),
   * as the Job's sessions.
   */
  gateway: z.object({ token: string(300).min(1), narrow: z.array(string(253).min(1)).min(1).max(32) }).optional(),
});
export type CheckRunMessage = z.infer<typeof CheckRunMessage>;

/** The first version whose runners clone a check through the Git gateway (`CheckRunMessage.gateway`): an older one is sent none. */
export const CHECK_GATEWAY_PROTOCOL = 68;

/** The first version whose runners take `check.stop`: an older one runs a stopped Job's check to its time limit. */
export const CHECK_STOP_PROTOCOL = 67;

/**
 * Stops a running check (protocol 67): its Job stopped, or its step failed while an early check ran. The runner removes its
 * worker at once. No reply: the server recorded the check as stopped already, and drops the runner's late `check.ran`.
 */
export const CheckStopMessage = z.object({ type: z.literal("check.stop"), requestId: id().min(1) });
export type CheckStopMessage = z.infer<typeof CheckStopMessage>;

/**
 * Why a runner couldn't run a check, in English, for the person: the only `check.ran` errors the server keeps
 * (`RunnerChecks.settle`), so a runner's reply puts none of its own words in a Job's proof past the content period.
 */
export const CHECK_REFUSALS = {
  public: "The check couldn't run: the repository isn't public, or couldn't be reached. Checks run only on public repositories for now.",
  branch: "The check couldn't run: the repository has no such branch. The Job must push its work there first.",
  copy: "The check couldn't run: the runner couldn't copy the commit.",
  /** Through the gateway: the repository wasn't served, the Job's tool can't read it, or its access ended. */
  served: "The check couldn't run: Dispand didn't serve the repository to it. Check that the tool that opened it can still read it.",
  /** The server's, for a Job that holds private code and a repository it didn't open: no check reaches past what the Job opened. */
  notOpened: "The check couldn't run: this Job holds private code, so it checks only a repository it opened with checkout_repository.",
  /** The server's, for a runner whose owner can't hold the Job now (`holdsRun`): it is sent nothing of it. */
  notHeld: "The check couldn't run: its runner's owner can't open everything this Job uses. Run the agent on another runner.",
  stopping: "The check couldn't run: the runner is stopping. Run the Job again once it's back.",
  notStarted: "The check couldn't run: the runner couldn't start it.",
  noSandbox: "The check couldn't run: this runner has no gVisor sandbox. Checks run only on a runner image under gVisor.",
  sandboxPending: "The check couldn't run: this runner's sandbox isn't ready yet.",
  noTime: "The check couldn't run: it didn't start within its time limit.",
  busy: "The check couldn't run: its runner already runs as many checks as it can at once. Run the Job again later.",
  /** The server's, for a runner it couldn't send the check to: it never ran, so a workspace's hold doesn't wait for it. */
  offline: "The check couldn't run: its runner is offline. Run the Job again once it's back.",
  /** The server's, for a check its runner disconnected from while it ran: it may run on there, so a hold waits for it. */
  cut: "The check was cut short: its runner disconnected while it ran.",
  /** The server's, for a runner before `CHECK_PROTOCOL`. */
  needsUpdate: "The check couldn't run: its runner needs an update to run checks.",
} as const;

/**
 * The reply to `check.run`: the commit it checked, and the command's exit code (`timedOut`: stopped at its limit), with the
 * end of its output; or why it couldn't run (`error`, one of `CHECK_REFUSALS`), which is nobody's failure.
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
