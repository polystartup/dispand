import { meter } from "../telemetry/index.ts";
import { hostTips } from "./host.ts";

// Looking at the host when its answer to a call was lost (`publish_branch`): what it shows decides only what it proves. Anything
// else leaves the call uncertain, for the agent or a person to settle (`tool_effects`); nothing is sent again on a guess.

/** A look's own deadline: the call's signal may be what stopped it. */
const LOOK_MS = 15_000;
const counts = meter("git");
const counted = <T extends string>(result: T): T => (counts.counter("dispand.git.looks").add(1, { "dispand.result": result }), result);

/**
 * Whether a push whose answer was lost landed: `landed` when every branch is at the commit pushed, `not` when every branch is
 * still where its lease held it (absent for a new one; an atomic push lands whole or not at all), else `unknown`.
 */
export async function pushLanded(
  remote: string,
  authorization: string,
  branches: { branch: string; oldSha: string | null; newSha: string }[],
): Promise<"landed" | "not" | "unknown"> {
  const tips = await hostTips(remote, authorization, AbortSignal.timeout(LOOK_MS));
  if (typeof tips === "string") return counted("unknown");
  const at = branches.map((b) => tips.refs.get(`refs/heads/${b.branch}`) ?? null);
  if (branches.every((b, i) => at[i] === b.newSha)) return counted("landed");
  if (branches.every((b, i) => at[i] === b.oldSha)) return counted("not");
  return counted("unknown");
}

/**
 * The open pull request from `head` into `base` whose opening answer was lost: its number and address, `none` when GitHub lists
 * none (opening it again is refused if it exists, so it is never opened twice), else `unknown`.
 */
export async function openedPullRequest(
  api: string,
  token: string,
  repo: { owner: string; name: string },
  { head, base }: { head: string; base: string },
): Promise<{ number: number; url: string } | "none" | "unknown"> {
  const found = await listedPullRequest(api, token, repo, { head, base });
  counted(typeof found === "string" ? found : "found");
  return found;
}

async function listedPullRequest(
  api: string,
  token: string,
  repo: { owner: string; name: string },
  { head, base }: { head: string; base: string },
): Promise<{ number: number; url: string } | "none" | "unknown"> {
  try {
    const query = new URLSearchParams({ state: "open", head: `${repo.owner}:${head}`, base });
    // To GitHub's own API (or a test's), with the repository's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls?${query}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "dispand" },
      redirect: "manual",
      signal: AbortSignal.timeout(LOOK_MS),
    });
    if (answer.status !== 200) {
      await answer.body?.cancel();
      return "unknown";
    }
    const listed = (await answer.json()) as unknown;
    if (!Array.isArray(listed)) return "unknown";
    if (listed.length === 0) return "none";
    const [pr] = listed as { number?: unknown; html_url?: unknown }[];
    return listed.length === 1 && typeof pr?.number === "number" && typeof pr.html_url === "string" ? { number: pr.number, url: pr.html_url } : "unknown";
  } catch {
    return "unknown";
  }
}
