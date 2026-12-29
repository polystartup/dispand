import { createServer, type Server } from "node:http";
import { expect, onTestFinished, test } from "vitest";
import { GithubAccessGone, type GithubMemo, GITHUB_REFUSALS, judge, readGithubChecks } from "./github-checks.ts";

type Answer = [number, unknown, Record<string, string>?];

/** A GitHub API that answers each path (its query aside) as `answers` says, 404 otherwise; and the tokens it was sent. */
async function github(answers: Record<string, Answer | (() => Answer)>): Promise<{ api: string; tokens: (string | undefined)[] }> {
  const tokens: (string | undefined)[] = [];
  const server: Server = createServer((req, res) => {
    tokens.push(req.headers.authorization);
    // The test's own table of answers, by path, on a loopback server: a Semgrep unsafe-dynamic-method false positive.
    // nosemgrep
    const found = answers[new URL(req.url!, "http://x").pathname];
    const [status, body, headers] = (typeof found === "function" ? found() : found) ?? [404, { message: "Not Found" }];
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  const address = server.address();
  return { api: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, tokens };
}

const sha = "a".repeat(40);
const repo = { owner: "acme", name: "shop" };
const at = { branch: "fix/login", sha };
const never = new AbortController().signal;
const anon = async () => null;
const R = "/repos/acme/shop";
/** A repository whose branch is at `sha`, with no pull request, whose default branch requires nothing, and `runs` on the commit. */
const shop = (runs: unknown[], more: Record<string, Answer | (() => Answer)> = {}): Record<string, Answer | (() => Answer)> => ({
  [R]: [200, { default_branch: "main" }],
  [`${R}/branches/fix%2Flogin`]: [200, { commit: { sha } }],
  [`${R}/pulls`]: [200, []],
  [`${R}/branches/main`]: [200, { commit: { sha: "b".repeat(40) }, protected: false }],
  [`${R}/rules/branches/main`]: [200, []],
  [`${R}/commits/${sha}/check-runs`]: [200, { total_count: runs.length, check_runs: runs }],
  [`${R}/commits/${sha}/status`]: [200, { total_count: 0, statuses: [] }],
  ...more,
});
let runId = 0;
const done = (name: string, conclusion: string) => ({ id: ++runId, name, status: "completed", conclusion });

test("a commit's checks pass once all finished well, every required one among them, and there was one; any that failed fails them", () => {
  expect(judge([done("ci", "success"), done("lint", "skipped")], [{ context: "deploy", state: "success" }], [{ context: "ci" }])).toEqual({ state: "passed" });
  expect(judge([done("ci", "success"), done("e2e", "cancelled")], [{ context: "x", state: "error" }], [])).toEqual({ state: "failed", failed: ["e2e", "x"] });
  // Missing evidence never passes: none at all, one still running, a required one not there yet.
  expect(judge([], [], [])).toEqual({ state: "waiting", waiting: [] });
  expect(judge([{ name: "ci", status: "in_progress", conclusion: null }], [{ context: "d", state: "pending" }], [])).toEqual({
    state: "waiting",
    waiting: ["ci", "d"],
  });
  expect(judge([done("ci", "success")], [], [{ context: "ci" }, { context: "build" }])).toEqual({ state: "waiting", waiting: ["build"] });
  // Required from one App: only a check run of that App stands for it, never a status or another App's run of that name.
  const app = (id: number) => ({ ...done("ci", "success"), app: { id } });
  expect(judge([app(15368)], [], [{ context: "ci", app: 15368 }])).toEqual({ state: "passed" });
  expect(judge([app(99)], [{ context: "ci", state: "success" }], [{ context: "ci", app: 15368 }])).toEqual({ state: "waiting", waiting: ["ci"] });
});

test("GitHub's checks are read with the tool's token on the commit, the base branch's required ones included, by protection and ruleset", async () => {
  const gh = await github(
    shop([done("ci", "success"), done("build", "success")], {
      [`${R}/pulls`]: [200, [{ base: { ref: "release" } }]],
      [`${R}/branches/release`]: [
        200,
        { commit: { sha }, protected: true, protection: { required_status_checks: { contexts: ["ci"], checks: [{ context: "ci", app_id: null }] } } },
      ],
      [`${R}/rules/branches/release`]: [200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "e2e" }] } }]],
    }),
  );
  // The pull request's base requires e2e, by a ruleset: not there yet, it is waited for.
  expect(await readGithubChecks(gh.api, async () => "t0k", repo, at, never)).toEqual({ state: "waiting", waiting: ["e2e"] });
  expect(new Set(gh.tokens)).toEqual(new Set(["Bearer t0k"]));
  // Anonymous without a token.
  const open = await github(shop([done("ci", "success")]));
  expect(await readGithubChecks(open.api, anon, repo, at, never)).toEqual({ state: "passed" });
  expect(new Set(open.tokens)).toEqual(new Set([undefined]));
});

test("a branch moved past the commit, or not on GitHub yet, is told apart; a refusal and hidden required checks are said, never skipped", async () => {
  const moved = await github(shop([done("ci", "success")], { [`${R}/branches/fix%2Flogin`]: [200, { commit: { sha: "c".repeat(40) } }] }));
  expect(await readGithubChecks(moved.api, anon, repo, at, never)).toEqual({ state: "moved", head: "c".repeat(40) });
  const notYet = await github(shop([done("ci", "success")], { [`${R}/branches/fix%2Flogin`]: [404, {}] }));
  expect(await readGithubChecks(notYet.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  const refused = await github(shop([], { [R]: [404, {}] }));
  expect(await readGithubChecks(refused.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.refused });
  // Protected, its protection hidden from who reads it; or its rulesets refused.
  const hidden = await github(shop([done("ci", "success")], { [`${R}/branches/main`]: [200, { commit: { sha }, protected: true }] }));
  expect(await readGithubChecks(hidden.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
  const rules = await github(shop([done("ci", "success")], { [`${R}/rules/branches/main`]: [403, {}] }));
  expect(await readGithubChecks(rules.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
});

test("GitHub not answering now, rate-limited, or answering what can't be read, is waited for, never a pass", async () => {
  const limited = await github(shop([done("ci", "success")], { [`${R}/commits/${sha}/status`]: [403, {}, { "x-ratelimit-remaining": "0" }] }));
  expect(await readGithubChecks(limited.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  const down = await github(shop([done("ci", "success")], { [`${R}/commits/${sha}/check-runs`]: [502, {}] }));
  expect(await readGithubChecks(down.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  const garbled = await github(shop([done("ci", "success")], { [`${R}/commits/${sha}/check-runs`]: [200, { nope: 1 }] }));
  expect(await readGithubChecks(garbled.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  // Nothing listens on port 9.
  expect(await readGithubChecks("http://127.0.0.1:9", anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
});

test("past the pages it reads, a push during the read, or a ruleset requiring workflows, nothing is said passed", async () => {
  // More check runs than five pages: the rest is missing evidence.
  const many = await github(
    shop([done("ci", "success")], { [`${R}/commits/${sha}/check-runs`]: [200, { total_count: 900, check_runs: [done("ci", "success")] }] }),
  );
  expect(await readGithubChecks(many.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  const statuses = await github(shop([done("ci", "success")], { [`${R}/commits/${sha}/status`]: [200, { total_count: 3, statuses: [] }] }));
  expect(await readGithubChecks(statuses.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  // The branch moved while its checks were read: out of date, not passed.
  let reads = 0;
  const pushed = await github(
    shop([done("ci", "success")], { [`${R}/branches/fix%2Flogin`]: () => [200, { commit: { sha: reads++ === 0 ? sha : "c".repeat(40) } }] }),
  );
  expect(await readGithubChecks(pushed.api, anon, repo, at, never)).toEqual({ state: "moved", head: "c".repeat(40) });
  const workflows = await github(shop([done("ci", "success")], { [`${R}/rules/branches/main`]: [200, [{ type: "workflows", parameters: {} }]] }));
  expect(await readGithubChecks(workflows.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
  // A secondary rate limit, with requests left: waited for, not refused.
  const secondary = await github(shop([done("ci", "success")], { [R]: [403, { message: "You have exceeded a secondary rate limit." }] }));
  expect(await readGithubChecks(secondary.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
});

test("every open pull request's base, every page of its rules, every source it requires, and the head again before a failure", async () => {
  // Opened into two bases: both answer, and the release branch's rule (on its rules' second page) requires e2e.
  const page = Array.from({ length: 100 }, () => ({ type: "pull_request" }));
  const two = await github(
    shop([done("ci", "success")], {
      [`${R}/pulls`]: [200, [{ base: { ref: "main" } }, { base: { ref: "release" } }]],
      [`${R}/branches/release`]: [200, { commit: { sha }, protected: false }],
      [`${R}/rules/branches/release`]: () => [
        200,
        pageOf++ === 0 ? page : [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "e2e" }] } }],
      ],
    }),
  );
  let pageOf = 0;
  expect(await readGithubChecks(two.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: ["e2e"] });
  // Required names whose sources protection doesn't give: what it requires can't be read.
  const unsourced = await github(
    shop([done("ci", "success")], {
      [`${R}/branches/main`]: [200, { commit: { sha }, protected: true, protection: { required_status_checks: { contexts: ["ci"] } } }],
    }),
  );
  expect(await readGithubChecks(unsourced.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
  // Some required names with their sources and some without, or a rule requiring checks it doesn't name: the same.
  const partly = await github(
    shop([done("ci", "success")], {
      [`${R}/branches/main`]: [
        200,
        { commit: { sha }, protected: true, protection: { required_status_checks: { contexts: ["ci", "deploy"], checks: [{ context: "ci", app_id: 1 }] } } },
      ],
    }),
  );
  expect(await readGithubChecks(partly.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
  const bare = await github(shop([done("ci", "success")], { [`${R}/rules/branches/main`]: [200, [{ type: "required_status_checks" }]] }));
  expect(await readGithubChecks(bare.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
  // A failure read while the branch moved: out of date, not a failure (which would use a try).
  let reads = 0;
  const moved = await github(
    shop([done("ci", "failure")], { [`${R}/branches/fix%2Flogin`]: () => [200, { commit: { sha: reads++ === 0 ? sha : "c".repeat(40) } }] }),
  );
  expect(await readGithubChecks(moved.api, anon, repo, at, never)).toEqual({ state: "moved", head: "c".repeat(40) });
});

test("pages that shift while read, or access taken back during the read, never pass", async () => {
  // A second page repeating the first one's run (a check run added meanwhile), or a total that changed: read again later.
  const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c${i}`, status: "completed", conclusion: "success" }));
  let shifted = 0;
  const repeats = await github(
    shop([], { [`${R}/commits/${sha}/check-runs`]: () => [200, { total_count: 150, check_runs: shifted++ === 0 ? first : first.slice(99) }] }),
  );
  expect(await readGithubChecks(repeats.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  let grew = 0;
  const totals = await github(
    shop([], {
      [`${R}/commits/${sha}/check-runs`]: () => [200, { total_count: grew++ === 0 ? 150 : 151, check_runs: grew === 1 ? first : [done("x", "success")] }],
    }),
  );
  expect(await readGithubChecks(totals.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  // The default branch changed during the read, to one that requires more: judged on what it requires now, not passed.
  let defaults = 0;
  const switched = await github(
    shop([done("ci", "success")], {
      [R]: () => [200, { default_branch: defaults++ < 1 ? "main" : "release" }],
      [`${R}/branches/release`]: [200, { commit: { sha }, protected: false }],
      [`${R}/rules/branches/release`]: [200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "e2e" }] } }]],
    }),
  );
  expect(await readGithubChecks(switched.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: ["e2e"] });
  // The tool disconnected after the first request: said so, not read on without it.
  let asked = 0;
  const gone = await github(shop([done("ci", "success")]));
  const token = async () => {
    if (asked++ > 0) throw new GithubAccessGone();
    return "t";
  };
  expect(await readGithubChecks(gone.api, token, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.noTool });
});

test("a wait reads what its commit answers to once, then only the checks and the branch, until a verdict reads it again", async () => {
  const paths: string[] = [];
  let ci = "in_progress";
  const answers = shop([]);
  const runs = `${R}/commits/${sha}/check-runs`;
  answers[runs] = () => [200, { total_count: 1, check_runs: [{ id: 1, name: "ci", status: ci, conclusion: ci === "completed" ? "success" : null }] }];
  const counted = Object.fromEntries(
    Object.entries(answers).map(([path, answer]) => [path, () => (paths.push(path), typeof answer === "function" ? answer() : answer)] as const),
  );
  const shop1 = await github(counted);
  const memo: GithubMemo = {};
  expect(await readGithubChecks(shop1.api, anon, repo, { ...at, memo }, never)).toEqual({ state: "waiting", waiting: ["ci"] });
  expect(memo).toMatchObject({ fresh: true, requirements: { targets: ["main"], required: [] } });
  expect(paths).toHaveLength(8);
  // While it runs: three requests a read, within GitHub's 60 an hour for an anonymous read over a wait.
  paths.length = 0;
  expect(await readGithubChecks(shop1.api, anon, repo, { ...at, memo }, never)).toEqual({ state: "waiting", waiting: ["ci"] });
  expect(paths).toEqual([runs, `${R}/commits/${sha}/status`, `${R}/branches/fix%2Flogin`]);
  // Finished: its requirements read again before the pass.
  ci = "completed";
  paths.length = 0;
  expect(await readGithubChecks(shop1.api, anon, repo, { ...at, memo }, never)).toEqual({ state: "passed" });
  expect(paths).toContain(R);
  // GitHub not answering: not fresh, so what the last read said stays.
  const down = { requirements: memo.requirements } as GithubMemo;
  expect(await readGithubChecks("http://127.0.0.1:9", anon, repo, { ...at, memo: down }, never)).toEqual({ state: "waiting", waiting: [] });
  expect(down.fresh).toBe(false);
});

test("a push not on GitHub yet costs two requests a read; a required check no longer required stops being waited for", async () => {
  const paths: string[] = [];
  const unpublished = await github(
    Object.fromEntries(
      Object.entries(shop([done("ci", "success")], { [`${R}/branches/fix%2Flogin`]: [404, {}] })).map(
        ([path, answer]) => [path, () => (paths.push(path), typeof answer === "function" ? answer() : answer)] as const,
      ),
    ),
  );
  expect(await readGithubChecks(unpublished.api, anon, repo, at, never)).toEqual({ state: "waiting", waiting: [] });
  expect(paths).toEqual([`${R}/branches/fix%2Flogin`, R]);
  // Kept from an earlier read, "e2e" was required; the rule that required it is gone: it passes on what's required now.
  const dropped = await github(shop([done("ci", "success")]));
  const memo: GithubMemo = { requirements: { targets: ["main"], required: [{ context: "e2e" }] }, readAt: Date.now() - 20 * 60_000 };
  expect(await readGithubChecks(dropped.api, anon, repo, { ...at, memo }, never)).toEqual({ state: "passed" });
  expect(memo.requirements).toEqual({ targets: ["main"], required: [] });
  // Read again lately: not again before twenty minutes, so GitHub's anonymous requests last the wait.
  const recent: GithubMemo = { requirements: { targets: ["main"], required: [{ context: "e2e", app: 7 }] }, readAt: Date.now() };
  expect(await readGithubChecks(dropped.api, anon, repo, { ...at, memo: recent }, never)).toEqual({ state: "waiting", waiting: ["e2e"] });
  // Its last read reads them again whatever their age.
  expect(await readGithubChecks(dropped.api, anon, repo, { ...at, memo: recent, last: true }, never)).toEqual({ state: "passed" });
  // A required status's context matches whatever its case; required code scanning can't be read.
  const cased = await github(
    shop([done("ci", "success")], {
      [`${R}/commits/${sha}/status`]: [200, { total_count: 1, statuses: [{ context: "deploy", state: "success" }] }],
      [`${R}/rules/branches/main`]: [200, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Deploy" }] } }]],
    }),
  );
  expect(await readGithubChecks(cased.api, anon, repo, at, never)).toEqual({ state: "passed" });
  const scanning = await github(shop([done("ci", "success")], { [`${R}/rules/branches/main`]: [200, [{ type: "code_scanning", parameters: {} }]] }));
  expect(await readGithubChecks(scanning.api, anon, repo, at, never)).toEqual({ state: "refused", error: GITHUB_REFUSALS.required });
});
