// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="#run">{children}</a> }));
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
const { keyboardConfirm } = await import("../../test/keyboard-confirm.ts");
const { RunnerSheet } = await import("./RunnerSheet.tsx");

// jsdom lacks what the Select's pointer handling and scrolling call.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const old = runnerRow({ id: "r_old", name: "Old box" });
const next = runnerRow({ id: "r_new", name: "New box" });

function sheet(runner = old) {
  fake.runners.list.mockResolvedValue([runner, next]);
  fake.runners.subscriptions.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunnerSheet runner={runner} onClose={() => {}} />
    </QueryClientProvider>,
  );
}

test("MoveRunner › a manager moves the harnesses to another runner, asked once, and is told what moved and what to check there", async () => {
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.move.mockResolvedValue({
    harnesses: [
      { id: "h1", name: "Claude" },
      { id: "h2", name: "Codex" },
    ],
    bypass: ["Codex"],
    codex: true,
    tools: {
      moved: [{ id: "t1", name: "Local mail", polls: ["New mail"], abandoned: false }],
      left: [{ id: "t2", name: "Files", reasons: ["session", "poll"] }],
    },
  });
  const user = userEvent.setup();
  sheet();
  await user.click(await screen.findByLabelText("Other runner"));
  await user.click(await screen.findByRole("option", { name: "New box" }));
  await user.click(screen.getByRole("button", { name: "Move the harnesses" }));
  expect(screen.getByText("Move the harnesses of Old box to New box?")).toBeTruthy();
  expect(fake.runners.move).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Move the harnesses" }));
  expect(fake.runners.move.mock.calls[0]![0]).toEqual({ runnerId: "r_old", targetId: "r_new", abandon: [] });
  const done = await screen.findByText("2 harnesses moved to New box.");
  expect(done.parentElement!.textContent).toContain("Set allowBypass on New box for what runs in bypass mode: Codex.");
  expect(done.parentElement!.textContent).toContain("Ordinary Codex chats need gVisor on the other runner.");
  expect(done.parentElement!.textContent).toContain("Local mail moved too: agents ask again before running its actions, and its polls start over (New mail)");
  expect(done.parentElement!.textContent).toContain("Files stays here for now (a session running here has it, its poll has items waiting or a walk under way)");
});

test("MoveRunner › the card lists what still runs on the runner, and the delete confirmation says work remains; a member can't move", async () => {
  workspace.role = "member";
  fake.runners.work.mockResolvedValue({ work: [{ runId: "run_1", agentName: "Writer", status: "running", live: true }], tools: [] });
  const user = userEvent.setup();
  // Their own Private runner, which they may delete but not move.
  sheet({ ...old, access: "private", mine: true });
  expect((await screen.findByText("Writer")).textContent).toBe("Writer");
  expect(screen.getByText("running")).toBeTruthy();
  expect(screen.queryByText("Move to another runner")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(screen.getByText(/Work still runs on this runner, or waits for it/)).toBeTruthy();
});

test("MoveRunner › while the runner stops, the card says what each Job it waits for is doing", async () => {
  fake.runners.work.mockResolvedValue({
    work: [
      { runId: "run_1", agentName: "Writer", status: "running", live: true, drain: "calling" },
      { runId: "run_2", agentName: "Sorter", status: "running", live: true },
    ],
    tools: [],
  });
  sheet({ ...old, draining: { leftMs: 120_000 } });
  expect(await screen.findByText("waiting for a tool call to finish")).toBeTruthy();
  expect(screen.getByText("running")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Stopping" })).toBeTruthy();
  // Back: an old drain state is not shown.
  cleanup();
  sheet(old);
  expect(await screen.findByText("Writer")).toBeTruthy();
  expect(screen.queryByText("waiting for a tool call to finish")).toBeNull();
});

test("MoveRunner › a tool its stuck poll holds can be moved anyway, its walk and waiting items dropped, on the manager's word", async () => {
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  fake.runners.move.mockResolvedValueOnce({
    harnesses: [{ id: "h1", name: "Claude" }],
    bypass: [],
    codex: false,
    tools: { moved: [], left: [{ id: "t1", name: "Local mail", reasons: ["poll"] }] },
  });
  fake.runners.move.mockResolvedValueOnce({
    harnesses: [],
    bypass: [],
    codex: false,
    tools: { moved: [{ id: "t1", name: "Local mail", polls: ["New mail"], abandoned: true }], left: [] },
  });
  const user = userEvent.setup();
  sheet();
  await user.click(await screen.findByLabelText("Other runner"));
  await user.click(await screen.findByRole("option", { name: "New box" }));
  await user.click(screen.getByRole("button", { name: "Move the harnesses" }));
  await user.click(screen.getByRole("button", { name: "Move the harnesses" }));
  await user.click(await screen.findByRole("button", { name: "Move Local mail anyway, dropping its poll's walk and waiting items" }));
  expect(fake.runners.move.mock.calls[1]![0]).toEqual({ runnerId: "r_old", targetId: "r_new", abandon: ["t1"] });
  expect(await screen.findByText(/The walk of Local mail's poll and its waiting items were dropped\./)).toBeTruthy();
  // The harnesses' receipt stays.
  expect(screen.getByText("1 harness moved to New box.")).toBeTruthy();
});

test("a runner's Delete and Move questions get the focus from the keyboard, and give it back", async () => {
  fake.runners.work.mockResolvedValue({ work: [], otherWork: false, tools: [] });
  const user = userEvent.setup();
  sheet();
  await keyboardConfirm("Delete", "Keep it");
  await user.click(await screen.findByLabelText("Other runner"));
  await user.click(await screen.findByRole("option", { name: "New box" }));
  await keyboardConfirm("Move the harnesses", "Keep them here");
});
