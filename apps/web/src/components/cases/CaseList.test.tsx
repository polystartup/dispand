// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children, params }: { children: ReactNode; params?: { runId?: string } }) => <a href={`/runs/${params?.runId}`}>{children}</a>,
}));
const { fake } = await import("../../test/fake-api.ts");
const { cliHarness, cloudHarness, tableView } = await import("../../test/fixtures.ts");
type Outputs = import("../../test/fake-api.ts").Outputs;
const { CaseList } = await import("./CaseList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const kept = (id: string, title: string, given: Partial<Outputs["cases"]["list"][number]> = {}): Outputs["cases"]["list"][number] => ({
  id,
  title,
  note: null,
  job: { id: `run_${id}`, createdAt: new Date("2026-11-05T12:00:00Z") },
  keptBy: "Ana",
  createdAt: new Date("2026-11-06T12:00:00Z"),
  contentUntil: new Date("2027-02-03T12:00:00Z"),
  ...given,
});
type Result = Outputs["cases"]["results"][number];
const side = (given: Partial<NonNullable<Result["job"]>> = {}): NonNullable<Result["job"]> => ({
  id: "run_then",
  createdAt: new Date("2026-11-05T12:00:00Z"),
  error: null,
  reply: "Filed under invoices.",
  spend: { estimatedMicros: 20_000, subscriptionMicros: 0 },
  durationMs: 4000,
  status: "succeeded",
  ...given,
});
const result = (id: string, title: string, run: Result["run"]): Result => ({ id, title, note: null, run, job: side({ id: `run_${id}` }) });
const now = (status: NonNullable<Result["run"]>["status"], given: Partial<NonNullable<Result["run"]>> = {}): NonNullable<Result["run"]> => ({
  ...side({ id: "run_now", reply: "I would file it.", durationMs: 9000, spend: { estimatedMicros: 30_000, subscriptionMicros: 0 } }),
  status,
  wouldHave: null,
  ...given,
});

const agent = (given: Partial<Parameters<typeof CaseList>[0]["agent"]> = {}) => ({ id: "agent_1", modelRule: null, harnessId: "harness_1", ...given });

const field = (id: string, name: string) => ({ id, tableId: "tbl_leads", name, type: "text" as const, choices: [], position: 0, referencesTableId: null });

function mount(props = agent()) {
  fake.harnesses.list.mockResolvedValue([cloudHarness(), cliHarness()]);
  fake.tables.get.mockResolvedValue(tableView({ id: "tbl_leads", name: "Leads", fields: [field("fld_name", "Name"), field("fld_email", "Email")] }));
  // Nothing run yet, unless the test says what the cases gave.
  if (!fake.cases.results.getMockImplementation()) fake.cases.results.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CaseList agent={props} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("an agent with no case says what a case is and where to keep one, and offers nothing to run", async () => {
  fake.cases.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByText("No case yet")).toBeTruthy();
  expect(screen.getByText(/Keep one with Keep as a case on the page of such a Job/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Run/ })).toBeNull();
  expect(fake.cases.list.mock.calls[0]![0]).toEqual({ agentId: "agent_1" });
});

test("each case shows its name, its note, its Job as a link and until when it is kept; Delete removes it and the focus goes to the tab's heading", async () => {
  fake.cases.list.mockResolvedValueOnce([kept("c1", "Invoice 42", { note: "File under invoices" }), kept("c2", "Invoice 43")]);
  fake.cases.delete.mockResolvedValue({ deleted: true });
  const user = mount();
  const first = (await screen.findByText("Invoice 42")).closest("li")!;
  expect(within(first).getByText("Right result: File under invoices")).toBeTruthy();
  expect(within(first).getByRole("link", { name: "From the Job of Nov 5, 2026" }).getAttribute("href")).toBe("/runs/run_c1");
  expect(within(first).getByText("Kept until Feb 3, 2027, when its Job's content goes.")).toBeTruthy();
  expect(within(screen.getByText("Invoice 43").closest("li")!).queryByText(/Right result/)).toBeNull();
  fake.cases.list.mockResolvedValue([kept("c2", "Invoice 43")]);
  await user.click(within(first).getByRole("button", { name: "Delete the case Invoice 42" }));
  expect(fake.cases.delete.mock.calls[0]![0]).toEqual({ id: "c1" });
  await waitFor(() => expect(screen.queryByText("Invoice 42")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Cases" })));
});

test("deleting the last case shows the empty state, with the focus on the tab's heading above it", async () => {
  fake.cases.list.mockResolvedValueOnce([kept("c1", "Invoice 42")]);
  fake.cases.delete.mockResolvedValue({ deleted: true });
  const user = mount();
  const button = await screen.findByRole("button", { name: "Delete the case Invoice 42" });
  fake.cases.list.mockResolvedValue([]);
  await user.click(button);
  expect(await screen.findByText("No case yet")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Cases" })));
});

test("a case whose Job the reader can't open says so, and twenty cases say an agent keeps at most that many", async () => {
  fake.cases.list.mockResolvedValue([kept("c0", "Gone", { job: null }), ...Array.from({ length: 19 }, (_, i) => kept(`c${i + 1}`, `Case ${i + 1}`))]);
  mount();
  expect(await screen.findByText("From a Job you can't open")).toBeTruthy();
  expect(screen.getByText("An agent keeps at most 20 cases: delete one first.")).toBeTruthy();
});

test("Run the cases asks first, Cancel gives the focus back to the button, and confirming starts them and lists those skipped with why", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "Invoice 42"), kept("c2", "Invoice 43")]);
  fake.cases.run.mockResolvedValue({ started: 1, skipped: ["c2"] });
  const user = mount();
  const open = await screen.findByRole("button", { name: "Run 2 cases" });
  await user.click(open);
  const dialog = await screen.findByRole("dialog", { name: "Run 2 cases as trials?" });
  expect(dialog.textContent).toContain(
    "Each starts a Job with the agent as it is now. Nothing is changed for real: each stops at the first change it would make. They cost about what 2 Jobs cost.",
  );
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(open);
  expect(fake.cases.run).not.toHaveBeenCalled();
  await user.click(open);
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Run 2 cases" }));
  expect(fake.cases.run.mock.calls[0]![0]).toEqual({ agentId: "agent_1" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const skipped = (await screen.findByText(/Not run, as each needs its trigger/)).closest("div")!;
  expect(within(skipped).getByText(/Invoice 43: Its trigger is gone, takes another input now/)).toBeTruthy();
  expect(document.activeElement).toBe(open);
});

test("on a runner the button is off and says why; with a model rule, or on an API, it is on", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "Invoice 42")]);
  mount(agent({ harnessId: "harness_cli" }));
  const button = (await screen.findByRole("button", { name: "Run 1 case" })) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(document.getElementById(button.getAttribute("aria-describedby")!)!.textContent).toBe(
    "Cases run only on agents that use a model's API for now: on a runner, the agent's own tools act outside Dispand's checks.",
  );
  cleanup();
  mount(agent({ harnessId: "harness_cli", modelRule: { match: [] } as never }));
  expect(((await screen.findByRole("button", { name: "Run 1 case" })) as HTMLButtonElement).disabled).toBe(false);
  cleanup();
  mount();
  expect(((await screen.findByRole("button", { name: "Run 1 case" })) as HTMLButtonElement).disabled).toBe(false);
});

test("results show Running, Waiting, and Waiting for the budget, each in a section named by its case, and say how many are in", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "A"), kept("c2", "B"), kept("c3", "C"), kept("c4", "D")]);
  const user = mount();
  await screen.findByRole("button", { name: "Run 4 cases" });
  fake.cases.results.mockResolvedValue([
    result("c1", "A", now("running")),
    result("c2", "B", now("queued")),
    result("c3", "C", now("budget")),
    result("c4", "D", now("finished")),
  ]);
  await user.click(screen.getByRole("button", { name: "Run 4 cases" }));
  fake.cases.run.mockResolvedValue({ started: 4, skipped: [] });
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Run 4 cases" }));
  const regions = await screen.findAllByRole("region");
  expect(regions.map((r) => r.getAttribute("aria-labelledby") && document.getElementById(r.getAttribute("aria-labelledby")!)!.textContent)).toEqual([
    "A",
    "B",
    "C",
    "D",
  ]);
  expect(within(screen.getByRole("region", { name: "A" })).getByRole("status").textContent).toBe("Running");
  expect(within(screen.getByRole("region", { name: "B" })).getByRole("status").textContent).toBe("Waiting");
  expect(within(screen.getByRole("region", { name: "C" })).getByRole("status").textContent).toBe("Waiting for the budget");
  expect(screen.getByText("1 of 4 cases have their result.").getAttribute("aria-live")).toBe("polite");
});

test("a finished result sets the Job of then beside now: replies, link, duration and cost, what it would have created, and a table with Then first", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "Invoice 42")]);
  fake.cases.results.mockResolvedValue([
    result(
      "c1",
      "Invoice 42",
      now("stopped", {
        wouldHave: { kind: "change", items: [{ tool: "rows_create", input: { tableId: "tbl_leads", values: { fld_name: "Acme", fld_email: "a@x.co" } } }] },
      }),
    ),
  ]);
  mount();
  const section = await screen.findByRole("region", { name: "Invoice 42" });
  const table = within(section).getByRole("table");
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent),
  ).toEqual(["Then (Job of Nov 5, 2026)", "Now"]);
  const [then, current] = within(table).getAllByRole("cell");
  expect(then!.textContent).toContain("Filed under invoices.");
  expect(within(then!).getByRole("link", { name: "Open the Job" }).getAttribute("href")).toBe("/runs/run_c1");
  expect(then!.textContent).toContain("Took 4 s · Estimated cost: $0.02");
  expect(current!.textContent).toContain("I would file it.");
  expect(current!.textContent).toContain("It would have:");
  // Once the table is read, it and its fields are named.
  await waitFor(() => expect(current!.textContent).toContain("Create a row in Leads: Name, Email"));
  expect(current!.textContent).toContain("Took 9 s · Estimated cost: $0.03");
  // Nothing is approved or applied from here.
  expect(within(section).queryByRole("button")).toBeNull();
});

test("a row's field deleted since is said, never its id; in a table the same proposal creates, fields go by the names it gives", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "D"), kept("c2", "P")]);
  const create = (input: unknown) => now("stopped", { wouldHave: { kind: "change", items: [{ tool: "rows_create", input }] } });
  fake.cases.results.mockResolvedValue([
    result("c1", "D", create({ tableId: "tbl_leads", values: { fld_name: "Acme", fld_gone: "x" } })),
    result("c2", "P", create({ tableId: { $item: 0 }, values: { Total: 3 } })),
  ]);
  mount();
  const deleted = await screen.findByRole("region", { name: "D" });
  await waitFor(() => expect(deleted.textContent).toContain("Create a row in Leads: Name, Deleted field"));
  expect(screen.getByRole("region", { name: "P" }).textContent).toContain("Create a row in a table: Total");
  expect(fake.tables.get.mock.calls.map(([input]) => input)).toEqual([{ id: "tbl_leads" }]);
});

test("a result says what it would have asked, that it finished without changing anything, or how it failed; an outside tool's action is named", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "Q"), kept("c2", "N"), kept("c3", "F"), kept("c4", "M")]);
  fake.cases.results.mockResolvedValue([
    result("c1", "Q", now("stopped", { wouldHave: { kind: "question", questions: ["Refund Acme?"] } })),
    result("c2", "N", now("finished")),
    result("c3", "F", now("failed", { error: "The model refused.", reply: null })),
    result("c4", "M", now("stopped", { wouldHave: { kind: "change", items: [{ tool: "Mail", action: "send_mail", input: {} }] } })),
  ]);
  mount();
  const text = async (name: string) => (await screen.findByRole("region", { name })).textContent;
  expect(await text("Q")).toContain("It would have asked you: Refund Acme?");
  expect(await text("N")).toContain("Finished without changing anything.");
  const failed = await text("F");
  expect(failed).toContain("The model refused.");
  expect(failed).toContain("No reply.");
  expect(await text("M")).toContain("Run the action send_mail of Mail");
});

test("a case whose Job the reader can't open still shows what it does now", async () => {
  fake.cases.list.mockResolvedValue([kept("c1", "Invoice 42")]);
  fake.cases.results.mockResolvedValue([{ ...result("c1", "Invoice 42", now("finished")), job: null }]);
  mount();
  const section = await screen.findByRole("region", { name: "Invoice 42" });
  expect(within(section).getAllByRole("columnheader")[0]!.textContent).toBe("Then");
  expect(section.textContent).toContain("Not available to you.");
  expect(section.textContent).toContain("I would file it.");
});
