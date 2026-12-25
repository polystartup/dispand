// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children, to, params, search }: { children: ReactNode; to: string; params?: { id?: string }; search?: { tab?: string } }) => (
    <a href={`${to.replace("$id", params?.id ?? "")}?tab=${search?.tab}`}>{children}</a>
  ),
}));
const { fake } = await import("../../test/fake-api.ts");
type Outputs = import("../../test/fake-api.ts").Outputs;
const { KeepCase } = await import("./KeepCase.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const open = (given: Partial<Outputs["cases"]["forJob"]> = {}): Outputs["cases"]["forJob"] => ({
  caseId: null,
  keepable: true,
  removed: false,
  contentUntil: new Date("2027-02-03T12:00:00Z"),
  full: false,
  ...given,
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <KeepCase runId="run_1" agentId="agent_1" />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("Keep as a case opens a form with an optional line and the date the copy goes, and keeping sends the line, then says it is kept and moves the focus there", async () => {
  fake.cases.forJob.mockResolvedValueOnce(open());
  fake.cases.keep.mockResolvedValue({ id: "case_1" });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Keep as a case" }));
  const dialog = await screen.findByRole("dialog", { name: "Keep as a case" });
  expect(within(dialog).getByText("A case keeps a copy of this Job's input until Feb 3, 2027, when the Job's own content goes.")).toBeTruthy();
  fake.cases.forJob.mockResolvedValue(open({ caseId: "case_1" }));
  await user.type(within(dialog).getByLabelText("What should a right result look like?"), "  A short reply  ");
  await user.click(within(dialog).getByRole("button", { name: "Keep" }));
  expect(fake.cases.keep.mock.calls[0]![0]).toEqual({ runId: "run_1", note: "A short reply" });
  const kept = await screen.findByText(/Kept as a case of its agent\./);
  expect(within(kept.closest("p")!).getByRole("link", { name: "See the agent's cases" }).getAttribute("href")).toBe("/settings/agents/agent_1?tab=cases");
  await waitFor(() => expect(document.activeElement).toBe(kept.closest("p")));
});

test("Cancel closes the form and gives the focus back to the button, keeping nothing; an empty line sends none", async () => {
  fake.cases.forJob.mockResolvedValue(open());
  fake.cases.keep.mockResolvedValue({ id: "case_1" });
  const user = mount();
  const button = await screen.findByRole("button", { name: "Keep as a case" });
  await user.click(button);
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(button);
  expect(fake.cases.keep).not.toHaveBeenCalled();
  await user.click(button);
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }));
  expect(fake.cases.keep.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("a refusal is shown in the form, which stays open", async () => {
  fake.cases.forJob.mockResolvedValue(open());
  fake.cases.keep.mockRejectedValue(new Error("This Job is still running."));
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Keep as a case" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This Job is still running.");
  expect(screen.getByRole("dialog")).toBeTruthy();
});

test("a Job whose input retention removed says so and has no button; a chat, schedule or button Job has nothing", async () => {
  fake.cases.forJob.mockResolvedValue(open({ removed: true, contentUntil: null }));
  mount();
  expect(await screen.findByText("This Job's input is no longer kept.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  fake.cases.forJob.mockResolvedValue(open({ keepable: false }));
  mount();
  await waitFor(() => expect(fake.cases.forJob).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByText(/input is no longer kept/)).toBeNull();
});

test("with twenty cases kept, the button is off and says an agent keeps at most twenty", async () => {
  fake.cases.forJob.mockResolvedValue(open({ full: true }));
  mount();
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Keep as a case" });
  expect(button.disabled).toBe(true);
  expect(document.getElementById(button.getAttribute("aria-describedby")!)!.textContent).toBe("An agent keeps at most 20 cases: delete one first.");
});

test("a Job already kept says so and links to the agent's cases", async () => {
  fake.cases.forJob.mockResolvedValue(open({ caseId: "case_1" }));
  mount();
  expect(await screen.findByText(/Kept as a case of its agent\./)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
