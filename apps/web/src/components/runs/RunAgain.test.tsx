// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Did = import("../../test/fake-api.ts").Outputs["jobs"]["did"];
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: unknown; params: { runId: string } }) => <a href={`/runs/${params.runId}`}>{children as string}</a>,
  useNavigate: () => navigate,
}));
const { RunAgain } = await import("./RunAgain.tsx");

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

function mount(rerun = { of: null as string | null, by: null as string | null, can: true }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RunAgain runId="run_1" rerun={rerun} />
    </QueryClientProvider>,
  );
}

test("a failed Job that changed nothing runs again at the press, and its new Job's page opens", async () => {
  fake.jobs.did.mockResolvedValue(did());
  fake.jobs.rerun.mockResolvedValue({ runId: "run_2" });
  mount();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run again" }).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Run again" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_2" } }));
  expect(fake.jobs.rerun.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("one that changed something first lists what may happen twice, its refusals and failures left out", async () => {
  fake.jobs.did.mockResolvedValue(
    did({
      changed: true,
      tables: [{ tableId: "t1", name: "Leads", created: 2, changed: 0, deleted: 0, refused: 1, failed: 0 }],
      actions: [
        { name: "Mail", action: "send", ok: 1, failed: 1, refused: 0 },
        { name: "Mail", action: "archive", ok: 0, failed: 2, refused: 0 },
      ],
      approvals: { asked: 1, allowed: 1, denied: 0 },
    }),
  );
  fake.jobs.rerun.mockRejectedValue(new Error("Its trigger is off: turn it on to run this Job again."));
  mount();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run again" }).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Run again" }));
  const list = screen.getByRole("list", { name: "Running it again may do this twice:" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["Leads: 2 rows created", "Mail · send: 1 done"]);
  expect(fake.jobs.rerun).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Run it again" }));
  fireEvent.click(screen.getByRole("button", { name: "Run it again" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Its trigger is off: turn it on to run this Job again.");
  expect(navigate).not.toHaveBeenCalled();
});

test("when what it did can't be read, or isn't all kept, the press asks first and says so", async () => {
  fake.jobs.did.mockRejectedValue(new Error("down"));
  mount();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run again" }).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Run again" }));
  expect(screen.getByText("What it did isn't all known: running it again may repeat some of it.")).toBeTruthy();
  expect(fake.jobs.rerun).not.toHaveBeenCalled();
  cleanup();
  fake.jobs.did.mockResolvedValue(did({ kept: false }));
  mount();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run again" }).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Run again" }));
  expect(screen.getByRole("button", { name: "Run it again" })).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();
  // A CLI's own shell isn't seen, nor what a consulted agent did in its own Job: both ask too.
  for (const unseen of [{ ranOn: "cli" as const }, { consults: 1 }]) {
    cleanup();
    fake.jobs.did.mockResolvedValue(did(unseen));
    mount();
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run again" }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    expect(screen.getByText("What it did isn't all known: running it again may repeat some of it.")).toBeTruthy();
  }
  expect(fake.jobs.rerun).not.toHaveBeenCalled();
});

test("each Job links to the other, and one that can't run again shows no button", () => {
  mount({ of: "run_0", by: "run_2", can: false });
  expect(screen.getByRole("link", { name: "Runs again a failed Job: open it" }).getAttribute("href")).toBe("/runs/run_0");
  expect(screen.getByRole("link", { name: "Run again: open the new Job" }).getAttribute("href")).toBe("/runs/run_2");
  expect(screen.queryByRole("button")).toBeNull();
  expect(fake.jobs.did).not.toHaveBeenCalled();
});
