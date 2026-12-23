// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
// The graph and its side panel aren't what's under test.
vi.mock("../components/workflow/Canvas.tsx", () => ({ Canvas: () => null }));
// Its schedule's "Make it mine" stands in for the panel's ownership controls.
vi.mock("../components/workflow/StepPanel.tsx", () => ({
  StepPanel: ({ ownership }: { ownership?: { apply: (ask: { takeOver: true }) => void } }) =>
    ownership ? <button onClick={() => ownership.apply({ takeOver: true })}>Make it mine</button> : null,
}));
const { Route } = await import("./_app.settings.workflows.$id.tsx");

beforeEach(() => {
  fake.agents.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.pages.list.mockResolvedValue([]);
});
afterEach(cleanup);

/** The editor, with the list beside it. */
function show() {
  const root = createRootRoute();
  // The tree as the app generates it: the editor reads its id from under `/_app`.
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const editor = Route.update({ id: "/settings/workflows/$id", path: "/settings/workflows/$id", getParentRoute: () => app } as never);
  const list = createRoute({ getParentRoute: () => app, path: "/settings/workflows", component: () => <h1>The list</h1> });
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([list, editor as never])]),
    history: createMemoryHistory({ initialEntries: ["/settings/workflows/wf_1"] }),
  });
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}

test("a saved edit offers to add the workflow's form to a page, which a schedule has none of", async () => {
  const user = userEvent.setup();
  const manual = { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } };
  const schedule = {
    type: "schedule" as const,
    field: { id: "start", key: "start", type: "schedule" as const, label: "Every day", cron: "0 9 * * *", timezone: "UTC" },
  };
  for (const trigger of [manual, schedule]) {
    const workflow = {
      id: "wf_1",
      name: "Invoices",
      version: 1,
      def: { trigger, steps: [], edges: [] },
      updatedAt: new Date(),
      archived: false,
      schedule: null,
      fires: [],
    };
    fake.workflows.get.mockResolvedValue(workflow as never);
    fake.workflows.update.mockImplementation(async ({ name }) => ({ ...workflow, name, version: 2 }) as never);
    show();
    await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
    expect(await screen.findByText("Workflow saved.", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: "Add to a page: Invoices 2" })).toHaveLength(trigger === manual ? 1 : 0);
    cleanup();
  }
});

test("Back after deleting a workflow doesn't reopen it from the cache", async () => {
  const user = userEvent.setup();
  const def = { trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } }, steps: [], edges: [] };
  fake.workflows.get.mockResolvedValue({ id: "wf_1", name: "Invoices", version: 1, def, updatedAt: new Date(), archived: false, schedule: null, fires: [] });
  fake.workflows.delete.mockResolvedValue(undefined);

  const router = show();

  await user.click(await screen.findByRole("button", { name: "Workflow menu" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete workflow" }));
  // The server's answer to the deleted one's id, held until the page has shown what it has meanwhile.
  let refuse!: (error: Error) => void;
  fake.workflows.get.mockClear().mockImplementation(() => new Promise((_resolve, reject) => (refuse = reject)));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete workflow" }));
  expect(await screen.findByRole("heading", { name: "The list" })).toBeTruthy();

  act(() => router.history.back());
  await vi.waitFor(() => expect(fake.workflows.get).toHaveBeenCalled());
  expect(screen.queryByRole("textbox", { name: "Workflow name" })).toBeNull();
  await act(async () => refuse(new Error("Not found")));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load the workflow.");
  expect(screen.queryByRole("textbox", { name: "Workflow name" })).toBeNull();
});

test("taking a workflow's schedule over goes through the autosave queue, and an edit made meanwhile keeps asking it", async () => {
  const user = userEvent.setup();
  const trigger = {
    type: "schedule" as const,
    field: { id: "start", key: "start", type: "schedule" as const, label: "Every day", cron: "0 9 * * *", timezone: "UTC" },
  };
  const workflow = { id: "wf_1", name: "Invoices", version: 1, def: { trigger, steps: [], edges: [] }, updatedAt: new Date(), archived: false, fires: [] };
  const schedule = { enabled: true, nextFireAt: null, workspaceKey: false, owner: { name: "Ada", you: false } };
  fake.workflows.get.mockResolvedValue({ ...workflow, schedule } as never);
  let release = () => {};
  fake.workflows.update.mockImplementationOnce(
    async ({ name }) => new Promise((done) => (release = () => done({ ...workflow, name, version: 2, schedule } as never))),
  );
  fake.workflows.update.mockImplementation(async ({ name }) => ({ ...workflow, name, version: 3, schedule }) as never);
  show();
  const name = await screen.findByRole("textbox", { name: "Workflow name" });
  // A save in flight; the take-over waits behind it, and an edit typed meanwhile carries it on.
  await user.type(name, " 2");
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalledTimes(1), { timeout: 5000 });
  await user.click(screen.getByRole("button", { name: "Make it mine" }));
  await user.type(name, "b");
  act(() => release());
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(fake.workflows.update.mock.calls[0]![0]).not.toHaveProperty("takeOver");
  expect(fake.workflows.update.mock.calls[1]![0]).toMatchObject({ name: "Invoices 2b", takeOver: true });
});
