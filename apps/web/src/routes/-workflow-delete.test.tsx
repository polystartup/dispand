// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
// The graph and its side panel aren't what's under test.
// Its "Pick a step" and "Add a step" stand in for a click on a step and for the "+" menu's pick.
// "Canvas to read" and "Settings to read" say the page made them only to read (`ReadOnlyCanvas`).
const { ReadOnlyCanvas } = await import("../components/workflow/AddStepMenu.tsx");
const { useContext } = await import("react");
vi.mock("../components/workflow/Canvas.tsx", () => ({
  Canvas: ({ onSelect, onAdd }: { onSelect: (id: string) => void; onAdd: (at: unknown, type: string) => void }) => (
    <>
      {useContext(ReadOnlyCanvas) && <p>Canvas to read</p>}
      <button onClick={() => onSelect("start")}>Pick a step</button>
      <button onClick={() => onAdd({ after: "start" }, "agent")}>Add a step</button>
    </>
  ),
}));
// Its schedule's "Make it mine" stands in for the panel's ownership controls, "Change the steps" and "Change them again" for any of its edits.
// Its "Agents offered" list stands in for the step's agent picker.
vi.mock("../components/workflow/StepPanel.tsx", () => ({
  StepPanel: ({
    ownership,
    agents,
    onChange,
    onPause,
  }: {
    ownership?: { apply: (ask: { takeOver: true }) => void };
    agents: { id: string; name: string }[];
    onChange: (def: unknown) => void;
    onPause: (enabled: boolean) => void;
  }) => (
    <>
      <ul aria-label="Agents offered">
        {agents.map((a) => (
          <li key={a.id}>{a.name}</li>
        ))}
      </ul>
      {useContext(ReadOnlyCanvas) && <p>Settings to read</p>}
      {ownership && <button onClick={() => ownership.apply({ takeOver: true })}>Make it mine</button>}
      {ownership && <button onClick={() => onPause(false)}>Pause</button>}
      <button onClick={() => onChange(manual("Run now"))}>Change the steps</button>
      <button onClick={() => onChange(manual("Go"))}>Change them again</button>
    </>
  ),
}));
const { failedRead } = await import("../test/failed-read.ts");
const { orpc } = await import("../lib/api.ts");
const { Route } = await import("./_app.settings.workflows.$id.tsx");

beforeEach(() => {
  fake.agents.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.pages.list.mockResolvedValue([]);
});
afterEach(cleanup);

/** The editor, with the list beside it. */
function show(id = "wf_1", client = createQueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const root = createRootRoute();
  // The tree as the app generates it: the editor reads its id from under `/_app`.
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const editor = Route.update({ id: "/settings/workflows/$id", path: "/settings/workflows/$id", getParentRoute: () => app } as never);
  const list = createRoute({ getParentRoute: () => app, path: "/settings/workflows", component: () => <h1>The list</h1> });
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([list, editor as never])]),
    history: createMemoryHistory({ initialEntries: [`/settings/workflows/${id}`] }),
  });
  render(
    <QueryClientProvider client={client}>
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
      access: "workspace" as const,
      schedule: null,
      fires: [],
      edits: true,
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
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def,
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    schedule: null,
    fires: [],
    edits: true,
  });
  fake.workflows.delete.mockResolvedValue(undefined);

  const router = show();

  await user.click(await screen.findByRole("button", { name: "Workflow menu" }));
  expect(document.title).toBe("Invoices · Dispand");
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

test("a schedule that couldn't be paused says so: it goes on starting runs", async () => {
  const field = { id: "start", key: "start", type: "schedule" as const, label: "Every day", cron: "0 9 * * *", timezone: "UTC" };
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def: { trigger: { type: "schedule", field }, steps: [], edges: [] },
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    fires: [],
    edits: true,
    schedule: { enabled: true, nextFireAt: null, workspaceKey: false, owner: { name: "Ada", you: true } },
  } as never);
  fake.workflows.setScheduleEnabled.mockRejectedValue(new Error("offline"));
  show();
  await userEvent.setup().click(await screen.findByRole("button", { name: "Pause" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not pause or resume the schedule. Try again.");
});

test("taking a workflow's schedule over goes through the autosave queue, and an edit made meanwhile keeps asking it", async () => {
  const user = userEvent.setup();
  const trigger = {
    type: "schedule" as const,
    field: { id: "start", key: "start", type: "schedule" as const, label: "Every day", cron: "0 9 * * *", timezone: "UTC" },
  };
  const workflow = {
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def: { trigger, steps: [], edges: [] },
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    fires: [],
    edits: true,
  };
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

const manual = (label: string) => ({
  trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label } },
  steps: [],
  edges: [],
});
const saved = (id: string, version: number, label: string) => ({
  id,
  name: "Invoices",
  version,
  def: manual(label),
  updatedAt: new Date(),
  archived: false,
  access: "workspace" as const,
  schedule: null,
  fires: [],
  edits: true,
});

test("coming back to a workflow changed meanwhile edits its newest version", async () => {
  const user = userEvent.setup();
  fake.workflows.get.mockResolvedValue(saved("wf_newer", 3, "Start"));
  const router = show("wf_newer");
  await screen.findByRole("textbox", { name: "Workflow name" });
  await act(() => router.navigate({ to: "/settings/workflows" }));

  fake.workflows.get.mockResolvedValue(saved("wf_newer", 4, "Approved"));
  fake.workflows.update.mockClear().mockImplementation(async ({ name }) => ({ ...saved("wf_newer", 4, "Approved"), name }) as never);
  act(() => router.history.back());
  await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalled(), { timeout: 5000 });
  expect(fake.workflows.update.mock.calls[0]![0]).toMatchObject({ name: "Invoices 2", version: 4, def: manual("Approved") });
});

test("coming back before an edit is saved shows the edit, and each save builds on the one before", async () => {
  const user = userEvent.setup();
  fake.workflows.get.mockResolvedValue(saved("wf_pending", 3, "Start"));
  let release = () => {};
  fake.workflows.update
    .mockClear()
    .mockImplementationOnce(async ({ name }) => new Promise((done) => (release = () => done({ ...saved("wf_pending", 4, "Start"), name } as never))));
  fake.workflows.update.mockImplementation(async ({ name }) => ({ ...saved("wf_pending", 4, "Start"), name }) as never);
  const router = show("wf_pending");
  await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
  await act(() => router.navigate({ to: "/settings/workflows" }));
  act(() => router.history.back());
  const name = await screen.findByRole("textbox", { name: "Workflow name" });
  expect((name as HTMLInputElement).value).toBe("Invoices 2");
  await user.type(name, "b");
  act(() => release());
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(fake.workflows.update.mock.calls.map(([input]) => [input.name, input.version])).toEqual([
    ["Invoices 2", 3],
    ["Invoices 2b", 4],
  ]);
});

test("an edit of a workflow changed elsewhere while it is open says so", async () => {
  const user = userEvent.setup();
  fake.workflows.get.mockResolvedValue(saved("wf_conflict", 3, "Start"));
  fake.workflows.update.mockRejectedValue(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  show("wf_conflict");
  await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
  expect(
    await screen.findByText("Not saved: this workflow changed elsewhere. Reload the page to edit its newest version.", {}, { timeout: 5000 }),
  ).toBeTruthy();
});

/** `id` on a server that keeps its steps and refuses a save made from an older version, as `workflows.update` does; `fate` loses the next save or its answer. */
function serve(id: string) {
  const server = { stored: saved(id, 1, "Start"), fate: "answered" as "answered" | "answer lost" | "lost" };
  // The database doesn't keep the order of the steps' keys.
  const reordered = (def: ReturnType<typeof manual>) => ({ edges: def.edges, steps: def.steps, trigger: def.trigger });
  fake.workflows.get.mockImplementation(async () => ({ ...server.stored, def: reordered(server.stored.def) }) as never);
  fake.workflows.update.mockReset().mockImplementation(async ({ name, def, version }) => {
    const fate = server.fate;
    server.fate = "answered";
    if (fate === "lost") throw new TypeError("Failed to fetch");
    const label = (def as ReturnType<typeof manual>).trigger.field.label;
    const { stored } = server;
    if (label !== stored.def.trigger.field.label) {
      if (version !== stored.version) throw Object.assign(new Error("changed"), { code: "CONFLICT" });
      server.stored = saved(id, version + 1, label);
    }
    server.stored = { ...server.stored, name };
    if (fate === "answer lost") throw new TypeError("Failed to fetch");
    return server.stored as never;
  });
  return server;
}
const status = (text: string) => vi.waitFor(() => expect(screen.getByRole("status").textContent).toBe(text), { timeout: 5000 });

test("an edit made after a save whose answer was lost is saved", async () => {
  const user = userEvent.setup();
  const server = serve("wf_lost");
  show("wf_lost");
  server.fate = "answer lost";
  await user.click(await screen.findByRole("button", { name: "Change the steps" }));
  await status("Couldn't save");
  expect(server.stored).toMatchObject({ version: 2, def: manual("Run now") });
  // Another one that never reached the server doesn't make it forget the first.
  server.fate = "lost";
  await user.click(screen.getByRole("button", { name: "Change them again" }));
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalledTimes(2), { timeout: 5000 });
  await status("Couldn't save");

  await user.type(screen.getByRole("textbox", { name: "Workflow name" }), " 2");
  await status("Saved");
  expect(server.stored).toMatchObject({ name: "Invoices 2", version: 3, def: manual("Go") });
});

test("an edit made after a save whose answer was lost is not saved over someone else's steps", async () => {
  const user = userEvent.setup();
  const server = serve("wf_lost_theirs");
  show("wf_lost_theirs");
  server.fate = "answer lost";
  await user.click(await screen.findByRole("button", { name: "Change the steps" }));
  await status("Couldn't save");
  server.stored = saved("wf_lost_theirs", 3, "Theirs");
  await user.click(screen.getByRole("button", { name: "Change them again" }));
  await status("Not saved: this workflow changed elsewhere. Reload the page to edit its newest version.");
  expect(server.stored).toMatchObject({ version: 3, def: manual("Theirs") });
});

test("an edit made after saves whose answers were lost is not saved over someone else's return to the steps first sent", async () => {
  const user = userEvent.setup();
  const server = serve("wf_lost_undone");
  show("wf_lost_undone");
  server.fate = "answer lost";
  await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
  await status("Couldn't save");
  server.fate = "answer lost";
  await user.click(screen.getByRole("button", { name: "Change the steps" }));
  await vi.waitFor(() => expect(server.stored).toMatchObject({ version: 2, def: manual("Run now") }), { timeout: 5000 });
  await status("Couldn't save");
  // Someone else undoes that change: the steps are again those the rename sent.
  server.stored = saved("wf_lost_undone", 3, "Start");
  await user.click(screen.getByRole("button", { name: "Change them again" }));
  await status("Not saved: this workflow changed elsewhere. Reload the page to edit its newest version.");
  expect(server.stored).toMatchObject({ version: 3, def: manual("Start") });
});

test("steps changed while the name is empty are saved under the last name", async () => {
  const user = userEvent.setup();
  fake.workflows.get.mockResolvedValue(saved("wf_unnamed", 1, "Run"));
  fake.workflows.update.mockClear().mockImplementation(async ({ name, def }) => ({ ...saved("wf_unnamed", 2, "Run"), name, def }) as never);
  show("wf_unnamed");
  await user.clear(await screen.findByRole("textbox", { name: "Workflow name" }));
  await user.click(screen.getByRole("button", { name: "Change the steps" }));
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalled(), { timeout: 5000 });
  expect(fake.workflows.update.mock.lastCall![0]).toMatchObject({ name: "Invoices", def: manual("Run now") });
  // The empty name itself isn't saved.
  await act(async () => {});
  expect(screen.getByRole("status").textContent).toBe("Edited");
});

test("a workflow with an issue says how many next to its status, and a failed save shows the failure alone", async () => {
  const user = userEvent.setup();
  const chat = { type: "chat" as const, field: { id: "start", key: "start", type: "chat" as const, label: "Ask", agentId: "agent_gone", prompt: "Hi" } };
  fake.workflows.get.mockResolvedValue({ ...saved("wf_issue", 1, "Start"), def: { trigger: chat, steps: [], edges: [] } } as never);
  fake.workflows.update.mockRejectedValue(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  show("wf_issue");
  await vi.waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/1 issue to fix before it can run/), { timeout: 5000 });
  await user.type(screen.getByRole("textbox", { name: "Workflow name" }), " 2");
  await vi.waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Not saved/), { timeout: 5000 });
  expect(screen.getByRole("status").textContent).not.toMatch(/issue/);
});

test.each([
  ["a refusal as older", Object.assign(new Error("changed"), { code: "CONFLICT" }), /^Not saved/],
  ["any other failure", new Error("boom"), /^Couldn't save/],
])("taking a schedule over fails when its save fails: %s", async (_, failure, said) => {
  const user = userEvent.setup();
  const trigger = {
    type: "schedule" as const,
    field: { id: "start", key: "start", type: "schedule" as const, label: "Every day", cron: "0 9 * * *", timezone: "UTC" },
  };
  const workflow = { ...saved("wf_over", 1, "Start"), def: { trigger, steps: [], edges: [] } };
  const schedule = { enabled: true, nextFireAt: null, workspaceKey: false, owner: { name: "Ada", you: false } };
  fake.workflows.get.mockResolvedValue({ ...workflow, schedule } as never);
  fake.workflows.update.mockReset().mockRejectedValue(failure);
  show("wf_over");
  await user.click(await screen.findByRole("button", { name: "Make it mine" }));
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalled(), { timeout: 5000 });
  await vi.waitFor(() => expect(screen.getByRole("status").textContent).toMatch(said), { timeout: 15000 });
});

test("a later read that fails keeps the editor", async () => {
  const def = { trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } }, steps: [], edges: [] };
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def,
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    schedule: null,
    fires: [],
    edits: true,
  });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  show("wf_1", client);
  await screen.findByRole("textbox", { name: "Workflow name" });
  fake.workflows.get.mockRejectedValue(new Error("offline"));
  await failedRead(client, orpc.workflows.get.key());
  expect(screen.getByRole("textbox", { name: "Workflow name" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a later read that is refused takes the editor off the page, and it stays off when the reader comes back", async () => {
  const def = { trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } }, steps: [], edges: [] };
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def,
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    schedule: null,
    fires: [],
    edits: true,
  });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = show("wf_1", client);
  await screen.findByRole("textbox", { name: "Workflow name" });
  expect(document.title).toBe("Invoices · Dispand");
  fake.workflows.get.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await failedRead(client, orpc.workflows.get.key());
  expect(screen.queryByRole("textbox", { name: "Workflow name" })).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe("Could not load the workflow.");
  expect(document.title).toBe("Dispand");
  await act(() => router.navigate({ to: "/settings/workflows" } as never));
  await screen.findByRole("heading", { name: "The list" });
  act(() => router.history.back());
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load the workflow.");
  expect(screen.queryByRole("textbox", { name: "Workflow name" })).toBeNull();
});

test("a later read that is refused keeps the editor while it holds an edit that isn't saved", async () => {
  const user = userEvent.setup();
  const def = { trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } }, steps: [], edges: [] };
  // Its own id: the autosave queue, which keeps the refused edit, outlives the editor.
  fake.workflows.get.mockResolvedValue({
    id: "wf_2",
    name: "Invoices",
    version: 1,
    def,
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    schedule: null,
    fires: [],
    edits: true,
  });
  fake.workflows.update.mockReset().mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  show("wf_2", client);
  await user.type(await screen.findByRole("textbox", { name: "Workflow name" }), " 2");
  fake.workflows.get.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await failedRead(client, orpc.workflows.get.key());
  await vi.waitFor(() => expect(fake.workflows.update).toHaveBeenCalled(), { timeout: 5000 });
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Workflow name" }).value).toBe("Invoices 2");
});

test("on a phone, opening a step brings its settings into view, the step already selected too; a wide screen leaves the page where it is", async () => {
  const user = userEvent.setup();
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  const def = { trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Run" } }, steps: [], edges: [] };
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def,
    updatedAt: new Date(),
    archived: false,
    access: "workspace" as const,
    schedule: null,
    fires: [],
    edits: true,
  });
  for (const phone of [false, true]) {
    window.matchMedia = ((query: string) => ({ matches: phone && query.includes("767"), addEventListener() {}, removeEventListener() {} })) as never;
    show();
    await user.click(await screen.findByRole("button", { name: "Pick a step" }));
    await screen.findByRole("complementary", { name: "Step settings" });
    await user.click(screen.getByRole("button", { name: "Pick a step" }));
    expect(scrollIntoView).toHaveBeenCalledTimes(phone ? 2 : 0);
    await user.click(screen.getByRole("button", { name: "Add a step" }));
    expect(scrollIntoView).toHaveBeenCalledTimes(phone ? 3 : 0);
    cleanup();
    scrollIntoView.mockClear();
  }
});

test("the workflow page says who has access to it, with Change to whoever manages it", async () => {
  fake.workflows.get.mockResolvedValue(saved("wf_access", 3, "Start"));
  fake.access.get.mockResolvedValue({
    version: "v1",
    name: "Invoices",
    owner: { userId: "ana", name: "Ana Diaz" },
    ownerHidden: false,
    access: "private",
    settings: ["private", "workspace"],
    gives: "edit",
    grants: [],
    manage: true,
    you: "ana",
    workspace: "Acme",
    fromPlugin: false,
  });
  show("wf_access");
  expect(await screen.findByText("Who has access: Private")).toBeTruthy();
  expect(fake.access.get).toHaveBeenCalledWith({ kind: "workflow", id: "wf_access" });
  expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
});

test("a Private workflow's steps may run its owner's private agents, as the server allows; a Workspace one only everyone's", async () => {
  const { agentRow } = await import("../test/fixtures.ts");
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_ledger", name: "Ledger", access: "private", ownerId: "ana" }),
    agentRow({ id: "agent_ben", name: "Ben's own", access: "private", ownerId: "ben" }),
    agentRow({ id: "agent_writer", name: "Writer", access: "workspace", ownerId: "ben" }),
  ]);
  const step = { id: "s1", key: "count", type: "agent" as const, name: "Count", agentId: "agent_ledger", prompt: "Count." };
  const workflow = { ...saved("wf_agents", 3, "Start"), def: { ...manual("Start"), steps: [step], edges: [{ from: "start", to: "s1" }] } };
  const access = (given: { access: "private" | "workspace" }) => ({
    version: "v1",
    name: "Invoices",
    owner: { userId: "ana", name: "Ana Diaz" },
    ownerHidden: false,
    settings: ["private" as const, "workspace" as const],
    gives: "edit" as const,
    grants: [],
    manage: true,
    you: "ana",
    workspace: "Acme",
    fromPlugin: false,
    ...given,
  });
  const offered = async () => {
    const list = await screen.findByRole("list", { name: "Agents offered" });
    return within(list)
      .queryAllByRole("listitem")
      .map((li) => li.textContent);
  };

  // Private: its owner's private agent is offered, and a step on it is no issue; another person's private agent never is.
  fake.workflows.get.mockResolvedValue({ ...workflow, access: "private" });
  fake.access.get.mockResolvedValue(access({ access: "private" }));
  const user = userEvent.setup();
  show("wf_agents");
  await user.click(await screen.findByRole("button", { name: "Pick a step" }));
  await vi.waitFor(async () => expect(await offered()).toEqual(["Ledger", "Writer"]));
  expect(screen.getByRole("status").textContent).toBe("Saved");
  cleanup();

  // Workspace: everyone's agents alone, and the step on a private one is an issue.
  fake.workflows.get.mockResolvedValue(workflow);
  fake.access.get.mockResolvedValue(access({ access: "workspace" }));
  show("wf_agents");
  await user.click(await screen.findByRole("button", { name: "Pick a step" }));
  await vi.waitFor(async () => expect(await offered()).toEqual(["Writer"]));
  expect(screen.getByRole("status").textContent).toBe("Saved · 1 issue to fix before it can run");
});

test("one who can only view a workflow reads it: its steps, name and settings stay as they are, nothing is saved, and it can't be deleted", async () => {
  const user = userEvent.setup();
  fake.workflows.update.mockClear();
  fake.workflows.get.mockResolvedValue({
    id: "wf_1",
    name: "Invoices",
    version: 1,
    def: manual("Run"),
    updatedAt: new Date(),
    archived: false,
    access: "custom" as const,
    schedule: null,
    fires: [],
    edits: false,
  });
  show();
  const name = await screen.findByRole("textbox", { name: "Workflow name" });
  expect((name as HTMLInputElement).readOnly).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("View only");
  expect(screen.getByText("You can run this workflow and read its steps. To change them, ask its owner for Can edit.")).toBeTruthy();
  expect(screen.getByText("Canvas to read")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Workflow menu" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Pick a step" }));
  expect(screen.getByText("Settings to read")).toBeTruthy();
  // An edit that came through anyway is never sent.
  await user.click(screen.getByRole("button", { name: "Change the steps" }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(fake.workflows.update).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toBe("View only");
});
