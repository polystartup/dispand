// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { addStep, defaultWorkflowDef, type WorkflowDef } from "@dispand/domain/workflows/model";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
// The graph and its side panel: here, only what the editor tells them.
const told = vi.hoisted(() => ({ issues: new Map<string, number>(), tables: [] as { id: string }[] }));
vi.mock("../components/workflow/Canvas.tsx", () => ({
  Canvas: ({ issueCounts }: { issueCounts: Map<string, number> }) => ((told.issues = issueCounts), null),
}));
vi.mock("../components/workflow/StepPanel.tsx", () => ({ StepPanel: ({ tables }: { tables: { id: string }[] }) => ((told.tables = tables), null) }));
const { Route } = await import("./_app.settings.workflows.$id.tsx");

beforeEach(() => {
  vi.resetAllMocks();
  fake.agents.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.pages.list.mockResolvedValue([]);
});
afterEach(cleanup);

/** The editor of a workflow whose one step creates a row of `tableId`. */
function show(id: string, tableId: string) {
  const made = addStep(defaultWorkflowDef("n_go"), { after: "n_go" }, "n_data", "data");
  const def: WorkflowDef = { ...made, steps: made.steps.map((s) => (s.type === "data" ? { ...s, tableId } : s)) };
  fake.workflows.get.mockResolvedValue({ id, name: "Payroll", version: 1, def, updatedAt: new Date(), archived: false, schedule: null, fires: [] } as never);
  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const editor = Route.update({ id: "/settings/workflows/$id", path: "/settings/workflows/$id", getParentRoute: () => app } as never);
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([editor as never])]),
    history: createMemoryHistory({ initialEntries: [`/settings/workflows/${id}`] }),
  });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return client;
}

test("a step on a table only managers open is no deleted table: it isn't read, and isn't an issue", async () => {
  show("wf_hidden", "managers-only");
  await screen.findByRole("textbox", { name: "Workflow name" });
  await waitFor(() => expect(fake.agents.list).toHaveBeenCalled());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(fake.tables.get).not.toHaveBeenCalled();
  expect(told.issues.get("n_data")).toBeUndefined();
});

test("a step's table refused since it was read is no longer shown to its panel", async () => {
  fake.tables.get.mockResolvedValue({ id: "t", name: "Salaries", fields: [] } as never);
  const client = show("wf_open", "t");
  await waitFor(() => expect(told.tables).toHaveLength(1));
  fake.tables.get.mockRejectedValue(new ORPCError("NOT_FOUND"));
  await act(async () => {
    await client.refetchQueries({ queryKey: [["tables"]] });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(told.tables).toHaveLength(0);
});

test("a refused autosave says why and takes the focus there; one that only failed leaves the person typing", async () => {
  const words = "Only a manager can change this: it uses a table only managers can open.";
  show("wf_refused", "managers-only");
  const name = await screen.findByRole("textbox", { name: "Workflow name" });
  fake.workflows.update.mockRejectedValue(new TypeError("Failed to fetch"));
  await userEvent.type(name, " 2");
  await waitFor(() => expect(screen.getByText("Couldn't save")).toBeTruthy(), { timeout: 5000 });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.activeElement).toBe(name);
  fake.workflows.update.mockRejectedValue(new ORPCError("FORBIDDEN", { message: words }));
  await userEvent.type(name, "3");
  const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
  expect(alert.textContent).toBe(words);
  expect(document.activeElement).toBe(alert);
});
