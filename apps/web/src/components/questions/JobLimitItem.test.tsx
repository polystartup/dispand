// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Notice = import("../../test/fake-api.ts").Outputs["questions"]["notices"][number];
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> }));
const { NoticeItem } = await import("./NoticeItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Source = Extract<Notice["notice"], { notice: "jobLimit" }>["source"];
const job = (runId: string) => ({ runId, limitCents: 500, spentMicros: 5_000_000, startedAt: new Date("2026-12-04T14:00:00Z"), agentId: "agt_clerk" });
const item = (runIds: string[], source: Source = { kind: "trigger", triggerId: "trg_invoice", name: "New invoice" }): Notice => ({
  id: "q_jobs",
  kind: "notice",
  status: "pending",
  notice: { kind: "notice", notice: "jobLimit", source, agentName: "Invoice clerk", openedAt: "2026-12-04T15:00:00.000Z" },
  answer: null,
  createdAt: new Date("2026-12-04T15:00:00Z"),
  answeredAt: null,
  answeredBy: null,
  jobLimit: { jobs: runIds.map(job) },
});

const ui = (n: Notice, onDone?: (said: string) => void) => (
  <I18nextProvider i18n={createI18n("en")}>
    <QueryClientProvider client={new QueryClient()}>
      <NoticeItem notice={n} onDone={onDone} />
    </QueryClientProvider>
  </I18nextProvider>
);

test("JobLimitItem › the answer names only the shown Jobs, for them only, and says what it did", async () => {
  fake.questions.letGoOn.mockResolvedValue({ jobs: 2 });
  const onDone = vi.fn();
  render(ui(item(["run_a", "run_b"]), onDone));
  const card = screen.getByRole("article", { name: "Notice: 2 Jobs of Invoice clerk reached their $5 limit" });
  // Each Job by its start, spend and limit, with no link to it: its addressee may not read it.
  const jobs = within(card).getAllByRole("listitem");
  expect(jobs).toHaveLength(2);
  expect(within(jobs[0]!).getByText("$5.00 of $5 spent")).toBeTruthy();
  expect(within(jobs[0]!).queryByRole("link")).toBeNull();
  expect(within(card).getByText("For these 2 Jobs only. New Jobs of New invoice keep its limit per Job.")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "Open the Jobs" })).toBeTruthy();
  // Prefilled with twice the limit.
  await userEvent.click(within(card).getByRole("button", { name: "Let them go on, up to $10 each" }));
  expect(fake.questions.letGoOn).toHaveBeenCalledWith({ questionId: "q_jobs", runIds: ["run_a", "run_b"], cents: 1000 }, expect.anything());
  expect(onDone).toHaveBeenCalledWith("2 Jobs may now spend up to $10 each.");
});

test("JobLimitItem › an amount at or below their limit is refused", async () => {
  render(ui(item(["run_a"])));
  const field = screen.getByLabelText("Its new limit");
  await userEvent.clear(field);
  await userEvent.type(field, "5");
  expect(screen.getByText("Enter more than $5, up to $1,000,000.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Let it go on, up to $0" }).disabled).toBe(true);
});

test("JobLimitItem › the confirmation opens on keeping them paused, returns focus when cancelled, and stops only the shown Jobs", async () => {
  fake.questions.stopJobLimit.mockResolvedValue({ jobs: 2 });
  const onDone = vi.fn();
  const { rerender } = render(ui(item(["run_a", "run_b"]), onDone));
  const stop = screen.getByRole("button", { name: "Stop these 2 Jobs" });
  await userEvent.click(stop);
  const dialog = screen.getByRole("dialog", { name: "Stop these 2 Jobs?" });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep them paused" }));
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(stop);
  expect(fake.questions.stopJobLimit).not.toHaveBeenCalled();

  await userEvent.click(stop);
  // A Job that joins while it is open isn't one the confirmation named.
  rerender(ui(item(["run_a", "run_b", "run_c"]), onDone));
  expect(screen.getByRole("dialog", { name: "Stop these 2 Jobs?" })).toBeTruthy();
  await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop them" }));
  expect(fake.questions.stopJobLimit).toHaveBeenCalledWith({ questionId: "q_jobs", runIds: ["run_a", "run_b"] }, expect.anything());
  expect(onDone).toHaveBeenCalledWith("Stopped 2 Jobs.");
});

test("JobLimitItem › Jobs that joined since it was opened are marked as new, and the answer names them too", async () => {
  fake.questions.letGoOn.mockResolvedValue({ jobs: 2 });
  const { rerender } = render(ui(item(["run_a"])));
  expect(screen.queryByText("New")).toBeNull();
  rerender(ui(item(["run_a", "run_b"])));
  const [a, b] = screen.getAllByRole("listitem");
  expect(within(a!).queryByText("New")).toBeNull();
  expect(within(b!).getByText("New")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Let them go on, up to $10 each" }));
  expect(fake.questions.letGoOn).toHaveBeenCalledWith(expect.objectContaining({ runIds: ["run_a", "run_b"] }), expect.anything());
});

test("JobLimitItem › a workflow run's item is only stopped here, its limit changed in settings", () => {
  render(ui(item(["run_flow"], { kind: "workflowRun", runId: "run_flow" })));
  expect(screen.getByText("A workflow run's steps go on once their agent's limit per Job is raised.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /go on/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Stop this Job" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Change the limit per Job" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Open the Jobs" })).toBeNull();
});
