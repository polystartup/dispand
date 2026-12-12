import { expect, test } from "vitest";
import { DirectoryError, searchDirectory, type SkillsDirectory } from "./skills-directory.ts";

// The skill directory: only the given words are sent, to the directory's own address; what any
// scanner flags, what has too few installs and what couldn't be audited is left out.

const BASE = "https://skills.example";
const pass = (provider: string) => ({ provider, slug: provider.toLowerCase(), status: "pass", riskLevel: "LOW", auditedAt: "2026-12-01T00:00:00Z" });

/** A directory answering from `routes` (path and query to a status and body), recording each URL asked. */
function fakeDirectory(routes: Record<string, [number, unknown] | [number, unknown, Record<string, string>]>): SkillsDirectory & { asked: string[] } {
  const asked: string[] = [];
  return {
    url: BASE,
    asked,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      asked.push(url);
      // A redirect is never followed: the directory's fetch is asked not to.
      expect(init?.redirect).toBe("manual");
      const [status, body, headers] = routes[url.slice(BASE.length)] ?? [404, { error: "not_found" }];
      return new Response(status === 302 ? null : JSON.stringify(body), { status, headers });
    }) as typeof fetch,
  };
}

const hit = (id: string, installs: number) => ({
  id,
  name: id.split("/").at(-1),
  source: id.split("/").slice(0, 2).join("/"),
  skillId: id.split("/").at(-1),
  installs,
});

test("search › sends only the given words, keeps audited GitHub skills, and leaves out what a scanner flags, few installs and unread audits", async () => {
  const dir = fakeDirectory({
    "/api/search?q=code+review": [
      200,
      {
        query: "code review",
        skills: [
          hit("acme/skills/code-review", 5000),
          hit("bad/skills/review", 9000),
          hit("tiny/skills/review", 12),
          hit("lost/skills/review", 800),
          hit("fresh/skills/review", 300),
          hit("blank/skills/review", 700),
          // An id whose skill segment isn't a slug never shapes an audit path.
          { id: "acme/skills/../../../admin", name: "admin", source: "acme/skills", installs: 9000 },
          // Nor a repository in another spelling than its own.
          { id: "acme/skills.git/code-review", name: "code-review", source: "acme/skills.git", installs: 9000 },
          { id: "acme/../code-review", name: "code-review", source: "acme/..", installs: 9000 },
          { id: "docs.example.com/review", name: "review", source: "docs.example.com", installs: 4000 },
        ],
      },
    ],
    "/api/search?q=release+notes": [200, { skills: [hit("acme/skills/code-review", 5000)] }],
    "/api/v1/skills/audit/acme/skills/code-review": [200, { id: "acme/skills/code-review", audits: [pass("Socket"), pass("Snyk")] }],
    "/api/v1/skills/audit/bad/skills/review": [200, { audits: [pass("Socket"), { provider: "Snyk", status: "warn", riskLevel: "MEDIUM" }] }],
    "/api/v1/skills/audit/lost/skills/review": [500, { error: "down" }],
    // A 200 whose body isn't audits is unread, never "not audited yet".
    "/api/v1/skills/audit/blank/skills/review": [200, null],
  });
  const result = await searchDirectory(dir, ["code review", "release notes"]);
  const kept = {
    id: "acme/skills/code-review",
    name: "code-review",
    repository: "acme/skills",
    page: `${BASE}/acme/skills/code-review`,
    installs: 5000,
    audits: [expect.objectContaining({ provider: "Socket", status: "pass" }), expect.objectContaining({ provider: "Snyk", status: "pass" })],
  };
  expect(result).toEqual({
    queries: [
      // Not audited yet (404): kept with no audits.
      { query: "code review", skills: [kept, expect.objectContaining({ id: "fresh/skills/review", audits: [] })] },
      { query: "release notes", skills: [kept] },
    ],
    leftOut: { flagged: 1, unaudited: 2, fewInstalls: 1 },
  });
  // The words, and the found skills' ids for their audits (each once): nothing else, nowhere else.
  expect(dir.asked.filter((u) => u.includes("/api/search"))).toEqual([`${BASE}/api/search?q=code+review`, `${BASE}/api/search?q=release+notes`]);
  expect(dir.asked.every((u) => u.startsWith(`${BASE}/api/`))).toBe(true);
  expect(dir.asked.filter((u) => u.endsWith("/acme/skills/code-review"))).toHaveLength(1);
  // The third-party text kept is only what the shape allows: no extra field passes through.
  expect(JSON.stringify(result)).not.toContain("skillId");
});

test("search › a redirect, an error or an answer of another shape fails the search, in Dispand's words only", async () => {
  for (const answer of [
    [302, null, { location: "http://internal.example/api/search" }],
    [500, { error: "secret internals" }],
    [200, { skills: "nope" }],
  ] as const) {
    const dir = fakeDirectory({ "/api/search?q=review": answer as never });
    const failed = await searchDirectory(dir, ["review"]).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(DirectoryError);
    expect((failed as Error).message).toBe("unreachable");
    // Nothing is fetched after the refused answer.
    expect(dir.asked).toHaveLength(1);
  }
});
