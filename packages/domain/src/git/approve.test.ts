import { createServer } from "node:http";
import { expect, onTestFinished, test } from "vitest";
import { approvePullRequest } from "./approve.ts";
import { githubFloor } from "./floors.ts";

const HEAD = "a".repeat(40);
const ARGS = { repository: "acme/api", pull_request: 7, head: HEAD };

/** GitHub's create-review endpoint, answering with `status`; what it was sent is kept. */
async function github(status: number, message = "") {
  const sent: { url: string; authorization: string; body: unknown }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      sent.push({ url: req.url ?? "", authorization: req.headers.authorization ?? "", body: JSON.parse(raw) });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? { id: 1, state: "APPROVED" } : { message }));
    });
  });
  const url = await new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)),
  );
  onTestFinished(() => void server.close());
  return { url, sent };
}

test("approve_pull_request sends an approving review on the commit named, with the tool's token", async () => {
  const gh = await github(200);
  const signal = AbortSignal.timeout(5_000);
  expect(await approvePullRequest(gh.url, "ghp_t", { ...ARGS, body: "Looks right." }, signal)).toEqual({
    text: `Approved #7 of acme/api at ${HEAD.slice(0, 7)}.`,
    isError: false,
  });
  expect(gh.sent).toEqual([
    { url: "/repos/acme/api/pulls/7/reviews", authorization: "Bearer ghp_t", body: { event: "APPROVE", commit_id: HEAD, body: "Looks right." } },
  ]);
});

test("GitHub's refusal is said, a lost answer is uncertain, and bad arguments or no token send nothing", async () => {
  const signal = AbortSignal.timeout(5_000);
  const own = await github(422, "Can not approve your own pull request");
  expect(await approvePullRequest(own.url, "t", ARGS, signal)).toEqual({
    text: "GitHub didn't approve #7 (422): Can not approve your own pull request",
    isError: true,
  });
  const lost = await github(502);
  expect(await approvePullRequest(lost.url, "t", ARGS, signal)).toMatchObject({ isError: true, unanswered: true });
  const none = await github(200);
  expect(await approvePullRequest(none.url, "t", { ...ARGS, head: "abc" }, signal)).toMatchObject({ isError: true, text: expect.stringContaining("Give") });
  expect(await approvePullRequest(none.url, undefined, ARGS, signal)).toMatchObject({ isError: true, text: expect.stringContaining("no token") });
  expect(none.sent).toEqual([]);
});

test("the GitHub server's review actions still never approve: a Run given to them covers comments only", () => {
  expect(githubFloor("github", "pull_request_review_write", { method: "create", event: "APPROVE" })).toBe("tools.call.githubApprove");
  // Dispand's own action takes no `event`: the floor lets it through.
  expect(githubFloor("github", "approve_pull_request", ARGS)).toBeNull();
});
