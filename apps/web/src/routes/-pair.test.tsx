// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { type AnyRoute, createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { type Workspace, WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { workspaceA, workspaceB } from "../test/workspace-router.tsx";
import { runnerRow } from "../test/fixtures.ts";
import { Route as Pair } from "./_app.pair.tsx";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const request = {
  machine: { name: "studio-mac", os: "linux 6.8", arch: "arm64", version: "0.1.0" },
  address: "192.0.2.10",
  createdAt: new Date(),
  runnerId: null,
};

async function open(url: string, workspace: Workspace = workspaceA) {
  const root = createRootRoute({
    ...workspaceSearch,
    component: () => (
      <WorkspaceScope workspaces={[workspace]} w={root.useSearch({ select: (search) => search.w })}>
        <Outlet />
      </WorkspaceScope>
    ),
  });
  const app = createRoute({ getParentRoute: () => root, id: "_app" }) as AnyRoute;
  const runners = createRoute({ getParentRoute: () => app, path: "/settings/harnesses/runners", component: () => null });
  const pair = Pair.update({ id: "/pair", path: "/pair", getParentRoute: () => app } as never);
  const router = createRouter({ routeTree: root.addChildren([app.addChildren([pair, runners])]), history: createMemoryHistory({ initialEntries: [url] }) });
  await act(async () => {
    render(<RouterProvider router={router as never} />);
    await router.load();
  });
  return router;
}

test("a manager checks the machine, approves it under the name typed, and is told once it is online", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  fake.runners.approvePairing.mockResolvedValue({ runnerId: "runner_new" });
  fake.runners.list.mockResolvedValue([{ ...runnerRow({ id: "runner_new", name: "Studio" }), status: "offline" }]);
  await open("/pair?code=ABCD-EFGH");
  expect(await screen.findByText("studio-mac")).toBeTruthy();
  expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
  expect(screen.getByText("linux 6.8 (arm64)")).toBeTruthy();
  expect(screen.getByText("192.0.2.10")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Runner name"), { target: { value: "Studio" } });
  fireEvent.click(screen.getByRole("checkbox"));
  // Who manages runners chooses whom it serves: the workspace, unless they keep it to their own work.
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Everyone in Alpha/ }).checked).toBe(true);
  expect(screen.getByText(/Whoever holds a runner’s machine can read everything that runs on it/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(await screen.findByText("Approved. Confirm the pairing on the machine: the runner connects once it is saved…")).toBeTruthy();
  expect(fake.runners.approvePairing.mock.calls[0]?.[0]).toEqual({ code: "ABCD-EFGH", name: "Studio", enroll: true, access: "workspace" });
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_new", name: "Studio" })]);
  expect(await screen.findByText("Studio is online.", undefined, { timeout: 5000 })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open the runner" }).getAttribute("href")).toBe("/settings/harnesses/runners?runner=runner_new");
});

test("an approval the machine declined says the runner was not added", async () => {
  fake.runners.pairing.mockResolvedValue({ ...request, runnerId: "runner_gone" });
  fake.runners.list.mockResolvedValue([runnerRow()]);
  await open("/pair?code=ABCD-EFGH");
  expect(await screen.findByText("The machine didn’t save this pairing, so the runner was not added. Run the pair command again to pair it.")).toBeTruthy();
});

test("a request already approved here shows its runner, not the form", async () => {
  fake.runners.pairing.mockResolvedValue({ ...request, runnerId: "runner_1" });
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_1", name: "Workstation" })]);
  await open("/pair?code=ABCD-EFGH");
  expect(await screen.findByText("Workstation is online.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

test("refusing says the machine was not added", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  fake.runners.refusePairing.mockResolvedValue();
  await open("/pair?code=ABCD-EFGH");
  fireEvent.click(await screen.findByRole("button", { name: "Refuse" }));
  expect(await screen.findByText("Refused. The machine was not added.")).toBeTruthy();
  expect(fake.runners.refusePairing.mock.calls[0]?.[0]).toEqual({ code: "ABCD-EFGH" });
  expect(fake.runners.approvePairing).not.toHaveBeenCalled();
});

test("a failed approval or refusal says so and keeps the form", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  fake.runners.approvePairing.mockRejectedValue(new Error("no"));
  fake.runners.refusePairing.mockRejectedValue(new Error("no"));
  await open("/pair?code=ABCD-EFGH");
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not approve the runner. Try again.");
  fireEvent.click(screen.getByRole("button", { name: "Refuse" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Could not refuse the request. Try again."));
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
});

test("an unknown or expired code says to pair again", async () => {
  fake.runners.pairing.mockRejectedValue(new Error("not found"));
  await open("/pair?code=ZZZZ-ZZZZ");
  expect((await screen.findByRole("alert")).textContent).toContain("unknown or has expired");
});

test("without a code, the one typed is looked up", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  const router = await open("/pair");
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Continue" });
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Code"), { target: { value: " abcd-efgh " } });
  fireEvent.click(button);
  expect(await screen.findByText("studio-mac")).toBeTruthy();
  expect(router.state.location.search).toMatchObject({ code: "abcd-efgh" });
  expect(fake.runners.pairing.mock.calls[0]?.[0]).toEqual({ code: "abcd-efgh" });
});

test("a manager may keep it to their own work: it is approved Private", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  fake.runners.approvePairing.mockResolvedValue({ runnerId: "runner_new" });
  fake.runners.list.mockResolvedValue([]);
  await open("/pair?code=ABCD-EFGH");
  fireEvent.click(await screen.findByRole("radio", { name: /Only my own work/ }));
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.runners.approvePairing.mock.calls[0]?.[0]).toMatchObject({ access: "private" }));
});

test("a member approves their own Private runner, with no choice to give it to the workspace and no Refuse", async () => {
  fake.runners.pairing.mockResolvedValue(request);
  fake.runners.approvePairing.mockResolvedValue({ runnerId: "runner_new" });
  fake.runners.list.mockResolvedValue([]);
  await open("/pair?code=ABCD-EFGH", workspaceB);
  expect(await screen.findByText("studio-mac")).toBeTruthy();
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByText(/It will be Private: it runs only your own work/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Refuse" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.runners.approvePairing.mock.calls[0]?.[0]).toMatchObject({ access: "private" }));
});

test("a Read-only person sees no machine and no button", async () => {
  await open("/pair?code=ABCD-EFGH", { ...workspaceB, role: "reader", permissions: [] });
  expect((await screen.findByRole("alert")).textContent).toBe("A Read-only person can't add a runner to Beta.");
  expect(fake.runners.pairing).not.toHaveBeenCalled();
  expect(screen.queryByRole("button")).toBeNull();
});
