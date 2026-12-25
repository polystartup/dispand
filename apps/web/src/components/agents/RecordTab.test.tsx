// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { triggerRow } = await import("../../test/fixtures.ts");
type Read = import("../../test/fake-api.ts").Outputs["agents"]["record"];
// A link is its target and search, to read the URL it would open.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, search, ...rest }: { children: unknown; to: string; params: { id: string }; search: Record<string, string> }) => (
    <a href={`${to.replace("$id", params.id)}?${new URLSearchParams(search).toString()}`} aria-label={(rest as { "aria-label"?: string })["aria-label"]}>
      {children as never}
    </a>
  ),
}));
const { RecordTab } = await import("./RecordTab.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

// Whole weeks in UTC, as the viewer's zone is when the browser says so.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
// A week starts at midnight where the browser is, as the server counts it in the zone it is sent.
const week = (start: string, counts: Partial<Read["weeks"][number]> = {}): Read["weeks"][number] => {
  const from = new Date(start);
  return {
    start: from,
    end: new Date(from.getTime() + 7 * 86_400_000),
    jobs: 0,
    finished: 0,
    failed: 0,
    stopped: 0,
    approvalsAsked: 0,
    approvalsRefused: 0,
    questionsLapsed: 0,
    medianMs: null,
    costCents: 0,
    ...counts,
  };
};
const busy = { jobs: 23, finished: 21, failed: 1, stopped: 1, approvalsAsked: 4, approvalsRefused: 1, questionsLapsed: 0, medianMs: 120_000, costCents: 126 };
const record = (weeks: Read["weeks"], marks: Read["marks"] = []): Read => ({ weeks, marks });

function mount() {
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Morning mail" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RecordTab agentId="agent_1" />
    </QueryClientProvider>,
  );
}
const norm = (s: string | null) => (s ?? "").replace(/[\s\u2009\u202f]+/g, " ");

test("the table has a caption, column headers, a row a week and a mark between weeks", async () => {
  fake.agents.record.mockResolvedValue(
    record([week("2026-12-14T00:00:00", busy), week("2026-12-07T00:00:00")], [{ at: new Date("2026-12-15T09:00:00Z"), kinds: ["instructions", "tools"] }]),
  );
  mount();
  const table = await screen.findByRole("table");
  expect(within(table).getByText(/Jobs, newest first/)).toBeTruthy();
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent),
  ).toEqual(["Week", "Jobs", "Finished", "Failed", "Stopped", "Approvals asked", "Refused", "Questions unanswered", "Median start to finish", "Cost"]);
  const rows = within(table).getAllByRole("row").slice(1);
  const cells = (r: HTMLElement) =>
    within(r)
      .getAllByRole("cell")
      .map((c) => norm(c.textContent));
  expect(norm(within(rows[0]!).getByRole("rowheader").textContent)).toBe("Dec 14 – 20");
  expect(cells(rows[0]!)).toEqual(["23", "21", "1", "1", "4", "1", "0", "2 min 0 s", "$1.26"]);
  expect(cells(rows[1]!)).toEqual(["Instructions changed · Tools changed"]);
  expect(norm(within(rows[2]!).getByRole("rowheader").textContent)).toBe("Dec 7 – 13");
  expect(cells(rows[2]!)).toEqual(["No Jobs"]);
  expect(norm(screen.getByText(/Counts of Jobs you may open/).textContent)).toBe(
    "Counts of Jobs you may open. Conversations aren't counted. Whether a Job did the right thing is on its page.",
  );
  expect(fake.agents.record.mock.calls[0]![0]).toEqual({ agentId: "agent_1", weeks: 12, timeZone: zone });
});

test("a column header breaks between words only, and the table scrolls in its own box", async () => {
  fake.agents.record.mockResolvedValue(record([week("2026-12-14T00:00:00", busy)]));
  mount();
  const table = await screen.findByRole("table");
  for (const header of within(table).getAllByRole("columnheader")) expect(header.className, header.textContent).not.toMatch(/overflow-wrap|break-/);
  expect(table.parentElement!.className).toContain("overflow-x-auto");
});

test("a model mark names both models, the harness's default when there is none", async () => {
  fake.agents.record.mockResolvedValue(
    record([week("2026-12-14T00:00:00", busy)], [{ at: new Date("2026-12-15T09:00:00Z"), kinds: ["model"], model: { from: "Claude Sonnet 5.5", to: null } }]),
  );
  mount();
  expect((await screen.findAllByText("Model: Claude Sonnet 5.5 → the harness's default")).length).toBe(2); // table and phone card
});

test("an agent with no Job in the weeks says its record starts with its first Job", async () => {
  fake.agents.record.mockResolvedValue(record([week("2026-12-14T00:00:00"), week("2026-12-07T00:00:00")]));
  mount();
  expect(await screen.findByText("No Job yet. Its record starts with its first Job.")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

test("choosing a trigger asks for its record, and its counts link to its Jobs", async () => {
  fake.agents.record.mockResolvedValue(record([week("2026-12-14T00:00:00", busy)]));
  mount();
  await screen.findByRole("table");
  fireEvent.change(screen.getByLabelText("Trigger"), { target: { value: "trigger_1" } });
  await vi.waitFor(() => expect(fake.agents.record.mock.calls.at(-1)![0]).toMatchObject({ triggerId: "trigger_1" }));
  const failed = within(await screen.findByRole("table")).getByRole("link", { name: /Failed: 1/ });
  const url = new URL(failed.getAttribute("href")!, "http://x");
  expect(url.pathname).toBe("/settings/agents/agent_1");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    tab: "jobs",
    jobsOnly: "true",
    status: "failed",
    triggerId: "trigger_1",
    from: new Date("2026-12-14T00:00:00").toISOString(),
    to: new Date("2026-12-21T00:00:00").toISOString(),
  });
});

test("only a count of Jobs, finished, failed or stopped is a link, and a zero is not", async () => {
  fake.agents.record.mockResolvedValue(record([week("2026-12-14T00:00:00", { ...busy, stopped: 0 })]));
  mount();
  const table = await screen.findByRole("table");
  expect(
    within(table)
      .getAllByRole("link")
      .map((l) => l.getAttribute("aria-label")),
  ).toEqual([expect.stringMatching(/^Jobs: 23/), expect.stringMatching(/^Finished: 21/), expect.stringMatching(/^Failed: 1/)]);
  const all = new URL(
    within(table)
      .getByRole("link", { name: /^Jobs: 23/ })
      .getAttribute("href")!,
    "http://x",
  );
  expect(all.searchParams.get("jobsOnly")).toBe("true");
  expect(all.searchParams.has("status")).toBe(false);
  expect(all.searchParams.has("triggerId")).toBe(false);
});

test("a phone's card lists each label before its number", async () => {
  fake.agents.record.mockResolvedValue(record([week("2026-12-14T00:00:00", busy)], [{ at: new Date("2026-12-15T09:00:00Z"), kinds: ["skills"] }]));
  mount();
  const card = (await screen.findAllByRole("listitem"))[0]!;
  const list = card.querySelector("dl")!;
  expect([...list.children].map((c) => `${c.tagName}:${norm(c.textContent)}`)).toEqual([
    "DT:Jobs",
    "DD:23",
    "DT:Finished",
    "DD:21",
    "DT:Failed",
    "DD:1",
    "DT:Stopped",
    "DD:1",
    "DT:Approvals asked",
    "DD:4",
    "DT:Refused",
    "DD:1",
    "DT:Questions unanswered",
    "DD:0",
    "DT:Median start to finish",
    "DD:2 min 0 s",
    "DT:Cost",
    "DD:$1.26",
  ]);
  expect(within(card).getByText("Skills changed")).toBeTruthy();
});

test("a failed read says so", async () => {
  fake.agents.record.mockRejectedValue(new Error("down"));
  mount();
  expect(await screen.findByRole("alert")).toBeTruthy();
});
