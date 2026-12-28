import { createServer, type Server } from "node:http";
import { expect, onTestFinished, test } from "vitest";
import { hostTips, isPublicRepository } from "./host.ts";
import { openPullRequest, publishedText } from "./publish.ts";
import { pushRefusal } from "./stage.ts";

/** A host that answers every request with `status` and `body`, and its address. */
async function host(status: number, body: string): Promise<string> {
  const server: Server = createServer((_req, res) => {
    res.statusCode = status;
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}
const never = new AbortController().signal;

test("a host's discovery that refuses, fails or says nothing readable is told apart from its branches", async () => {
  for (const status of [401, 403, 404]) expect(await hostTips(await host(status, ""), "Basic eA==", never)).toBe("refused");
  expect(await hostTips(await host(500, "oops"), "Basic eA==", never)).toBe("failed");
  expect(await hostTips(await host(200, "not a git advertisement"), "Basic eA==", never)).toBe("failed");
  // Nothing listens on port 9.
  expect(await hostTips("http://127.0.0.1:9", "Basic eA==", never)).toBe("failed");
});

test("a repository is public only when GitHub says so readably: a refusal, an unreadable answer or no answer counts as private", async () => {
  const repo = { owner: "acme", name: "api" };
  expect(await isPublicRepository(await host(200, JSON.stringify({ private: false, visibility: "public" })), "t", repo, never)).toBe(true);
  expect(await isPublicRepository(await host(200, JSON.stringify({ private: false, visibility: "internal" })), "t", repo, never)).toBe(false);
  expect(await isPublicRepository(await host(404, "{}"), "t", repo, never)).toBe(false);
  expect(await isPublicRepository(await host(200, "not json"), "t", repo, never)).toBe(false);
  // Nothing listens on port 9.
  expect(await isPublicRepository("http://127.0.0.1:9", "t", repo, never)).toBe(false);
});

test("a pull request opened, or why not, in Dispand's words", async () => {
  const repo = { owner: "acme", name: "api" };
  const pr = { head: "dispand/x", base: "main", title: "X" };
  const open = async (status: number, body: unknown) => openPullRequest(await host(status, JSON.stringify(body)), "t", repo, pr, never);
  expect(await open(201, { number: 7, html_url: "https://github.com/acme/api/pull/7" })).toEqual({ number: 7, url: "https://github.com/acme/api/pull/7" });
  expect(await open(422, { message: "A pull request already exists" })).toEqual({ error: expect.stringContaining("may exist already") });
  for (const status of [401, 403, 404]) expect(await open(status, {})).toEqual({ error: expect.stringContaining("can't open pull requests") });
  // A server error, or a 201 whose answer isn't a pull request: it may have opened, so the call is uncertain, never failed.
  for (const status of [500, 502]) expect(await open(status, {})).toEqual({ error: `GitHub answered ${status}.`, lost: true });
  expect(await open(201, { nothing: true })).toEqual({ error: "GitHub's answer couldn't be read.", lost: true });
  expect(await open(409, {})).toEqual({ error: "GitHub answered 409." });
  expect(await openPullRequest("http://127.0.0.1:9", "t", repo, pr, never)).toEqual({ error: "GitHub couldn't be reached.", lost: true });
});

test("once the branch landed, a pull request whose answer was lost is told as unknown, and the call as uncertain", () => {
  expect(publishedText("Pushed", { number: 7, url: "u" })).toEqual({ text: "Pushed. Opened pull request #7: u", isError: false });
  expect(publishedText("Pushed", { error: "GitHub answered 502.", lost: true })).toEqual({
    text: "Pushed, but GitHub answered 502. Whether the pull request opened is unknown: check on GitHub before asking again.",
    isError: true,
    unanswered: true,
  });
  expect(publishedText("Pushed", { error: "GitHub answered 409." })).toEqual({
    text: "Pushed, but the pull request wasn't opened: GitHub answered 409.",
    isError: true,
  });
});

test("the host's refusal of a push is said in Dispand's words, never the host's", () => {
  expect(pushRefusal("! [rejected] (stale info)")).toContain("changed on the host");
  expect(pushRefusal("remote: error: GH006: Protected branch update failed")).toContain("protected");
  expect(pushRefusal("refusing to allow a Personal Access Token to create or update workflow")).toContain("workflow files");
  expect(pushRefusal("remote: Permission to acme/api.git denied")).toContain("can't push");
  expect(pushRefusal("something else entirely")).toBe("The host refused the push.");
});
