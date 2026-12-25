// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Did = import("../../test/fake-api.ts").Outputs["jobs"]["did"];
const { RunDid } = await import("./RunDid.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const did = (extra: Partial<Did> = {}): Did => ({
  kept: true,
  conversation: false,
  ranOn: "api",
  tables: [],
  actions: [],
  questions: { asked: 0, answered: 0 },
  approvals: { asked: 0, allowed: 0, denied: 0 },
  memoryWrites: 0,
  handed: 0,
  consults: 0,
  refused: 0,
  changed: false,
  ...extra,
});

function mount(succeeded = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RunDid runId="run_1" live={false} succeeded={succeeded} />
    </QueryClientProvider>,
  );
}

test("it lists the rows per table, each tool action with how it ended, and what it asked", async () => {
  fake.jobs.did.mockResolvedValue(
    did({
      changed: true,
      tables: [{ tableId: "t1", name: "Leads", created: 3, changed: 12, deleted: 0, refused: 0, failed: 0 }],
      actions: [{ name: "Mail", action: "send", ok: 4, failed: 1, refused: 0 }],
      approvals: { asked: 2, allowed: 1, denied: 1 },
      memoryWrites: 1,
      handed: 2,
      refused: 1,
    }),
  );
  mount();
  const section = await screen.findByRole("region", { name: "What it did" });
  expect(within(section).getByText("Leads: 3 rows created, 12 changed")).toBeTruthy();
  expect(within(section).getByText("Mail · send: 4 done, 1 failed")).toBeTruthy();
  expect(within(section).getByText("Asked 2 approvals: 1 allowed, 1 denied")).toBeTruthy();
  expect(within(section).getByText("Wrote to memory 1 time")).toBeTruthy();
  expect(within(section).getByText("Handed over 2 files")).toBeTruthy();
  expect(within(section).getByText("1 call refused")).toBeTruthy();
  expect(within(section).queryByText("Finished without changing anything.")).toBeNull();
  expect(fake.jobs.did.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("a Job on a model API that changed nothing says so, and one on a CLI says what isn't seen", async () => {
  fake.jobs.did.mockResolvedValue(did());
  mount();
  expect(await screen.findByText("Finished without changing anything.")).toBeTruthy();
  cleanup();
  fake.jobs.did.mockResolvedValue(did({ ranOn: "cli" }));
  mount();
  expect(await screen.findByText("No row changed and no tool action through Dispand.")).toBeTruthy();
  expect(screen.getByText(/What the CLI did in its own shell isn't seen/)).toBeTruthy();
});

test("a conversation, or a Job whose oldest rows are gone, gets no mark", async () => {
  fake.jobs.did.mockResolvedValue(did({ conversation: true }));
  mount();
  await vi.waitFor(() => expect(fake.jobs.did).toHaveBeenCalled());
  expect(screen.queryByRole("region")).toBeNull();
  cleanup();
  // Its oldest rows gone, it can't say it changed nothing.
  fake.jobs.did.mockResolvedValue(did({ kept: false }));
  mount();
  expect(await screen.findByText(/not all of what it did is kept/)).toBeTruthy();
  expect(screen.queryByText("Finished without changing anything.")).toBeNull();
});

test("a table deleted since, a call of Dispand's own tool, its questions and its consults each get their line", async () => {
  fake.jobs.did.mockResolvedValue(
    did({
      changed: true,
      tables: [{ tableId: "t1", name: null, created: 0, changed: 0, deleted: 2, refused: 0, failed: 0 }],
      actions: [{ name: "pages_create", action: null, ok: 1, failed: 0, refused: 0 }],
      questions: { asked: 2, answered: 1 },
      consults: 1,
    }),
  );
  mount();
  const section = await screen.findByRole("region", { name: "What it did" });
  expect(within(section).getByText("A deleted table: 2 deleted")).toBeTruthy();
  expect(within(section).getByText("pages_create: 1 done")).toBeTruthy();
  expect(within(section).getByText("Asked 2 questions, 1 answered")).toBeTruthy();
  expect(within(section).getByText("Consulted another agent 1 time")).toBeTruthy();
});
