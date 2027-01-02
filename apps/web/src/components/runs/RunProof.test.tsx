// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RunProof } = await import("./RunProof.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = "2026-12-28T09:00:00.000Z";

test("Dispand's checks first, passed or not, then the agent's words as its own; nothing without proof", async () => {
  fake.tables.list.mockResolvedValue([{ id: "tbl_1", name: "Reminders" }] as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(
    <QueryClientProvider client={client}>
      <RunProof
        proof={[
          { kind: "claim", text: "Ran the tests: 12 passed.", at },
          { kind: "wrote", tableId: "tbl_1", passed: true, at },
          { kind: "row", version: null, passed: false, at },
        ]}
      />
    </QueryClientProvider>,
  );
  const block = screen.getByRole("region", { name: "Proof" });
  expect(await within(block).findByText("Added or changed a row in Reminders")).toBeTruthy();
  const items = within(block).getAllByRole("listitem");
  expect(items.map((i) => i.firstChild?.textContent)).toEqual([
    "Added or changed a row in Reminders",
    "The row that started it was deleted",
    "The agent says: Ran the tests: 12 passed.",
  ]);
  expect(within(block).getByText("The agent's own words. Dispand didn't check this.")).toBeTruthy();
  rerender(
    <QueryClientProvider client={client}>
      <RunProof proof={undefined} />
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("region", { name: "Proof" })).toBeNull();
});

test("a runner's check: running, passed, failed with what it wrote, out of time, or the runner's reason it didn't run", async () => {
  const check = { kind: "check" as const, requestId: "req_1", runnerId: "rn_1", repository: "https://github.com/a/b", branch: "main", startedAt: at };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunProof
        proof={[
          { ...check, sha: null, passed: null, at: null },
          { ...check, sha, passed: true, exitCode: 0, at },
          { ...check, sha, passed: false, exitCode: 1, output: "1 test failed", at },
          { ...check, sha, passed: false, timedOut: true, at },
          { ...check, sha: null, passed: null, error: "The check couldn't run: the runner is stopping.", at },
          // The branch its Job published, gone with its content: the commit alone.
          { ...check, branch: "", sha, passed: true, exitCode: 0, at },
          { ...check, branch: "", sha, passed: false, exitCode: 2, at },
          { ...check, branch: "", sha, passed: false, timedOut: true, at },
        ]}
      />
    </QueryClientProvider>,
  );
  const items = within(screen.getByRole("region", { name: "Proof" })).getAllByRole("listitem");
  expect(items.map((i) => i.firstChild?.textContent)).toEqual([
    "Checking main…",
    "The check passes on commit 0123456 of main",
    "The check fails on commit 0123456 of main (exit code 1)",
    "The check ran out of time on commit 0123456 of main",
    "The check couldn't run: the runner is stopping.",
    "The check passes on commit 0123456",
    "The check fails on commit 0123456 (exit code 2)",
    "The check ran out of time on commit 0123456",
  ]);
  expect(within(items[2]!).getByText("1 test failed").closest("details")).toBeTruthy();
});

test("while its agent corrects a failed check, which try, under that check; its own early checks say they don't count", () => {
  const check = { kind: "check" as const, requestId: "req_1", runnerId: "rn_1", repository: "https://github.com/a/b", branch: "main", startedAt: at };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunProof
        proof={[
          { ...check, sha, passed: false, exitCode: 1, early: true, at },
          { ...check, requestId: "req_2", sha, passed: false, exitCode: 1, corrected: true, at },
        ]}
        correcting={{ try: 2, of: 3 }}
      />
    </QueryClientProvider>,
  );
  const [early, last] = within(screen.getByRole("region", { name: "Proof" })).getAllByRole("listitem");
  expect(within(early!).getByText("The agent ran this check itself while it worked. It doesn't count: the check after it finishes does.")).toBeTruthy();
  expect(within(early!).queryByText("Correcting (try 2 of 3)")).toBeNull();
  expect(within(last!).getByText("Correcting (try 2 of 3)")).toBeTruthy();
});

test("a branch its Job published shows the commit it sent, and whether GitHub confirmed it, apart from its checks", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sha = "c".repeat(40);
  render(
    <QueryClientProvider client={client}>
      <RunProof
        proof={[
          { kind: "published", repository: "acme/shop", branch: "fix/login", sha, confirmed: true, at },
          { kind: "published", repository: "acme/shop", branch: "fix/other", sha, confirmed: false, at },
          { kind: "published", repository: "acme/shop", branch: "fix/old", sha, confirmed: false, at, imported: true },
        ]}
      />
    </QueryClientProvider>,
  );
  const items = within(screen.getByRole("region", { name: "Proof" })).getAllByRole("listitem");
  expect(items.map((i) => i.firstChild?.textContent)).toEqual([
    "Published commit ccccccc to fix/login of acme/shop",
    "Published commit ccccccc to fix/other of acme/shop",
    "Published commit ccccccc to fix/old of acme/shop",
  ]);
  expect(items[0]!.textContent).toContain("GitHub confirmed it has this commit");
  expect(items[1]!.textContent).toContain("Dispand couldn't confirm this commit on GitHub");
  expect(items[2]!.textContent).toContain("From an imported workspace: Dispand didn't see this push");
});

test("GitHub's checks on the commit: waited for, passed and checked by GitHub, failed with which, or why they weren't read", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const check = {
    kind: "check" as const,
    requestId: "req_1",
    runnerId: null,
    repository: "https://github.com/a/b",
    branch: "main",
    sha,
    startedAt: at,
    github: { until: at },
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunProof
        proof={[
          { ...check, passed: null, at: null },
          { ...check, passed: true, at },
          { ...check, passed: false, output: "e2e", at },
          { ...check, passed: null, error: "GitHub's checks didn't finish within the time the trigger gives them.", output: "ci", at },
        ]}
      />
    </QueryClientProvider>,
  );
  const items = within(screen.getByRole("region", { name: "Proof" })).getAllByRole("listitem");
  expect(items.map((i) => i.firstChild?.textContent)).toEqual([
    "Waiting for GitHub's checks on commit 0123456 of main…",
    "GitHub's checks pass on commit 0123456 of main",
    "GitHub's checks fail on commit 0123456 of main",
    "GitHub's checks didn't finish within the time the trigger gives them.",
  ]);
  expect(items[1]!.textContent).toContain("Checked by GitHub");
  expect(within(items[2]!).getByText("The checks that failed")).toBeTruthy();
  expect(within(items[3]!).getByText("The checks still running or not there yet")).toBeTruthy();
  // Not read, nobody checked: Dispand says so, not GitHub.
  expect(items[3]!.textContent).toContain("Checked by Dispand");
  cleanup();
  // From an imported workspace: what its file says GitHub said, never as checked by GitHub here.
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunProof proof={[{ ...check, passed: true, at, github: { until: at, imported: true } }]} />
    </QueryClientProvider>,
  );
  const [imported] = within(screen.getByRole("region", { name: "Proof" })).getAllByRole("listitem");
  expect(imported!.textContent).toContain("From an imported workspace");
  expect(imported!.textContent).not.toContain("Checked by GitHub");
});

test("an agent's send-back under its check: who and when, its guidance as its own words, and what it did; none kept, no quote", async () => {
  const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import("@tanstack/react-router");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const sent = { agentId: "agt_r", runId: "run_r", name: "Reviewer", at, sha, exitCode: 1 };
  const check = { kind: "check" as const, requestId: "req_1", runnerId: "rn_1", repository: "https://github.com/a/b", branch: "main", startedAt: at };
  const proof = [
    {
      ...check,
      sha,
      passed: false,
      exitCode: 1,
      at,
      sentBack: [
        { ...sent, guidance: "Fix the login test, not the assertion." },
        { ...sent, guidance: "" },
      ],
    },
  ];
  const root = createRootRoute({ component: () => <RunProof proof={proof} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }) });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  expect((await screen.findAllByText(/^Sent back by the agent Reviewer, /)).length).toBe(2);
  expect(screen.getByText("Fix the login test, not the assertion.")).toBeTruthy();
  // Its words are said to be its own once: the blanked one has none to quote.
  expect(screen.getAllByText(/Reviewer's own words\. Dispand didn't check this\./).length).toBe(1);
  expect(screen.getAllByRole("link", { name: "See what Reviewer did" })[0]!.getAttribute("href")).toBe("/settings/workflows/runs/run_r");
});
