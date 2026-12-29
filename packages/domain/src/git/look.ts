import { meter } from "../telemetry/index.ts";
import { hostTips } from "./host.ts";

// Looking at the host when its answer to a call was lost (`publish_branch`): what it shows decides only what it proves. Anything
// else leaves the call uncertain, for the agent or a person to settle (`tool_effects`); nothing is sent again on a guess.

/** A look's own deadline: the call's signal may be what stopped it. */
const LOOK_MS = 15_000;
const counts = meter("git");
const counted = <T extends string>(result: T): T => (counts.counter("dispand.git.looks").add(1, { "dispand.result": result }), result);

/**
 * Whether a push whose answer was lost landed: `landed` when every branch is at the commit pushed (an atomic push lands whole or
 * not at all), else `unknown`. Branches still where their lease held them prove nothing: the host may still be taking the push.
 */
export async function pushLanded(remote: string, authorization: string, branches: { branch: string; newSha: string }[]): Promise<"landed" | "unknown"> {
  const tips = await hostTips(remote, authorization, AbortSignal.timeout(LOOK_MS));
  if (typeof tips === "string") return counted("unknown");
  return counted(branches.every((b) => tips.refs.get(`refs/heads/${b.branch}`) === b.newSha) ? "landed" : "unknown");
}

/** How far GitHub's clock may be behind ours when a pull request's creation time is compared with the call's start. */
const SKEW_MS = 5_000;

/**
 * The pull request this call opened, whose opening answer was lost: the one from `head` at the commit pushed into `base` with its
 * title, created since `since`, open or not. Else `unknown`: none listed yet may still be opening, and one made before isn't this call's.
 */
export async function openedPullRequest(
  api: string,
  token: string,
  repo: { owner: string; name: string },
  pr: { head: string; sha: string; base: string; title: string },
  since: Date,
): Promise<{ number: number; url: string } | "unknown"> {
  const found = await listedPullRequest(api, token, repo, pr, since);
  counted(found === "unknown" ? found : "found");
  return found;
}

async function listedPullRequest(
  api: string,
  token: string,
  repo: { owner: string; name: string },
  { head, sha, base, title }: { head: string; sha: string; base: string; title: string },
  since: Date,
): Promise<{ number: number; url: string } | "unknown"> {
  try {
    const query = new URLSearchParams({ state: "all", head: `${repo.owner}:${head}`, base });
    // To GitHub's own API (or a test's), with the repository's checked names: a Semgrep SSRF false positive.
    // nosemgrep
    const answer = await fetch(`${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls?${query.toString()}`, {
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
    const ours = (listed as { number?: unknown; html_url?: unknown; title?: unknown; created_at?: unknown; head?: { sha?: unknown } }[]).filter(
      (p) =>
        typeof p.number === "number" &&
        p.head?.sha === sha &&
        typeof p.html_url === "string" &&
        p.title === title &&
        typeof p.created_at === "string" &&
        Date.parse(p.created_at) >= since.getTime() - SKEW_MS,
    );
    const [pr] = ours;
    return ours.length === 1 && pr ? { number: pr.number as number, url: pr.html_url as string } : "unknown";
  } catch {
    return "unknown";
  }
}
