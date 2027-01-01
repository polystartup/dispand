// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentDetail, pollAction, tableRow, tableView, toolEntry, toolRow, triggerRow } = await import("../../test/fixtures.ts");
const { orpc } = await import("../../lib/api.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({ ...(await original<typeof import("@tanstack/react-router")>()), useNavigate: () => navigate }));
const { keyboardConfirm } = await import("../../test/keyboard-confirm.ts");
const { TriggerSheet } = await import("./TriggerSheet.tsx");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

// An existing trigger's Spending section reads its limits apart from the form: none set.
beforeEach(() => {
  fake.spending.trigger.mockResolvedValue(spendingRead());
  // Nobody set the budgets' time zone.
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC", timeZoneSet: false } as never);
});

/** A trigger's limits as `spending.trigger` reads them: no budget, the agent's limit per Job, no other limit. */
function spendingRead(over: Record<string, unknown> = {}) {
  return { budget: null, jobLimit: { cents: null, agentCents: null, workspaceCents: 500 }, others: [], ...over } as never;
}

function mount(trigger?: unknown) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TriggerSheet agentId="agent_1" trigger={trigger as never} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onClose, client };
}

test("TriggerSheet refuses an empty name and saves a chat trigger", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  const { user, onClose } = mount();
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(screen.getByRole("alert").textContent).toBe("Give the trigger a name");
  expect(fake.triggers.create).not.toHaveBeenCalled();

  await user.type(screen.getByLabelText("Name"), "Ask the clerk");
  await user.type(screen.getByLabelText("Instructions"), "Help with the mail.");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toEqual({
    agentId: "agent_1",
    name: "Ask the clerk",
    instructions: "Help with the mail.",
    concurrency: "parallel",
    config: { kind: "manual", placement: "chat" },
  });
  expect(onClose).toHaveBeenCalled();
});

test("TriggerSheet creates a schedule trigger, one at a time", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  await user.click(screen.getByRole("radio", { name: "Every day" }));
  await user.click(screen.getByRole("checkbox", { name: /One at a time/ }));
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({
    name: "Morning mail",
    concurrency: "one-at-a-time",
    config: { kind: "schedule", cron: "0 9 * * *", timezone: expect.any(String) },
  });
});

test("TriggerSheet creates a trigger that starts by itself off, to try it first; a chat has no such choice", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  const { user } = mount();
  expect(screen.queryByRole("button", { name: "Create, off" })).toBeNull();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.type(screen.getByLabelText("Instructions"), "File the mail.");
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  const off = screen.getByRole("button", { name: "Create, off" });
  expect(off.getAttribute("aria-describedby")).toBe("trigger-create-off-hint");
  await user.click(off);
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ name: "Morning mail", enabled: false, config: { kind: "schedule" } });
});

test("TriggerSheet › at View alone, a trigger is read, never changed or deleted, and says whom to ask", async () => {
  mount({ ...(triggerRow() as object), id: "trigger_1", kind: "manual", config: { kind: "manual", placement: "button" }, lastFires: [], edits: false });
  expect(await screen.findByText("You can start this trigger and read its settings. To change them, ask its owner for Can edit.")).toBeTruthy();
  expect(screen.getByLabelText("Name").matches(":disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Delete trigger" }).matches(":disabled")).toBe(true);
});

test("TriggerSheet › on Stem, one without Change workspace settings makes a trigger theirs alone, told why, and reads a shared one", async () => {
  workspace.role = "member";
  onTestFinished(() => {
    workspace.role = "manager";
  });
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", builtIn: "assistant" }));
  fake.triggers.create.mockResolvedValue(triggerRow());
  const stemOwn = "Only you use this trigger: opening it to others takes Change workspace settings, as Stem runs in everyone's chats.";
  const { user } = mount();
  expect(await screen.findByText(stemOwn)).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "Workspace" })).toBeNull();
  await user.type(screen.getByLabelText("Name"), "My questions");
  await user.type(screen.getByLabelText("Instructions"), "Answer me.");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ access: "private", accounts: [] });
  cleanup();
  // Its chat, everyone's: read, with why.
  mount({ ...(triggerRow() as object), id: "trigger_1", kind: "manual", access: "workspace", lastFires: [], edits: false });
  expect(
    await screen.findByText("You can start this trigger and read its settings. Changing it takes Change workspace settings: ask someone who holds it."),
  ).toBeTruthy();
  expect(screen.queryByText(stemOwn)).toBeNull();
  // A manager makes one as on any agent.
  cleanup();
  workspace.role = "manager";
  mount();
  await screen.findByLabelText("Name");
  expect(screen.queryByText(stemOwn)).toBeNull();
});

test("TriggerSheet edits a trigger without changing its kind, and deletes it", async () => {
  fake.triggers.update.mockResolvedValue(triggerRow());
  fake.triggers.delete.mockResolvedValue(undefined);
  const trigger = {
    id: "trigger_1",
    agentId: "agent_1",
    name: "Go",
    kind: "manual",
    enabled: true,
    instructions: "Old.",
    concurrency: "parallel",
    config: { kind: "manual", placement: "button" },
    lastFires: [],
  };
  const { user } = mount(trigger);
  expect(screen.queryByRole("radio", { name: "Schedule" })).toBeNull();
  await user.clear(screen.getByLabelText("Instructions"));
  await user.type(screen.getByLabelText("Instructions"), "New.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toEqual({
    id: "trigger_1",
    name: "Go",
    instructions: "New.",
    concurrency: "parallel",
    enabled: true,
    config: { kind: "manual", placement: "button" },
  });
  // Deleting asks first, with the forms that go with it, whoever's pages they are on.
  fake.triggers.forms.mockResolvedValue({ forms: 2, others: 1, built: 1 });
  await user.click(screen.getByRole("button", { name: "Delete trigger" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Go?" });
  expect(fake.triggers.delete).not.toHaveBeenCalled();
  expect(fake.triggers.forms.mock.calls[0]![0]).toEqual({ id: "trigger_1" });
  expect(await within(dialog).findByText("2 forms on pages start it, and are deleted with it. 1 of them is on someone else's page.")).toBeTruthy();
  expect(within(dialog).getByText("1 page built by an agent starts it: its button stops working.")).toBeTruthy();
  // The safe choice comes first and has the focus.
  const buttons = within(dialog).getAllByRole("button");
  expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Turn off instead", "Delete trigger"]);
  expect(document.activeElement).toBe(buttons[0]);
  await user.click(within(dialog).getByRole("button", { name: "Delete trigger" }));
  expect(fake.triggers.delete.mock.calls[0]![0]).toEqual({ id: "trigger_1" });
});

test("TriggerSheet › the delete confirmation cancels, or turns the trigger off with nothing else of the form", async () => {
  fake.triggers.forms.mockResolvedValue({ forms: 0, others: 0, built: 0 });
  fake.triggers.update.mockResolvedValue(triggerRow());
  const trigger = triggerRow({ id: "trigger_1", name: "Go", enabled: true, config: { kind: "manual", placement: "button" } });
  const { user, onClose } = mount(trigger);
  await user.type(screen.getByLabelText("Instructions"), " Unsaved.");
  await user.click(screen.getByRole("button", { name: "Delete trigger" }));
  let dialog = await screen.findByRole("dialog", { name: "Delete Go?" });
  await within(dialog).findByText(/turn it off instead/);
  expect(within(dialog).queryByText(/forms? on pages? starts?/)).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog", { name: "Delete Go?" })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  // The focus goes back to the button that opened it.
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete trigger" }));

  await user.click(screen.getByRole("button", { name: "Delete trigger" }));
  dialog = await screen.findByRole("dialog", { name: "Delete Go?" });
  await user.click(within(dialog).getByRole("button", { name: "Turn off instead" }));
  expect(fake.triggers.update.mock.calls).toEqual([[{ id: "trigger_1", enabled: false }, expect.anything()]]);
  expect(fake.triggers.delete).not.toHaveBeenCalled();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

test("TriggerSheet › a trigger already off offers no turning off, and deleting waits for the count", async () => {
  let counted: (value: { forms: number; others: number; built: number }) => void = () => {};
  fake.triggers.forms.mockReturnValue(new Promise((resolve) => (counted = resolve)) as never);
  const trigger = triggerRow({ id: "trigger_1", name: "Go", enabled: false, config: { kind: "manual", placement: "button" } });
  const { user } = mount(trigger);
  await user.click(screen.getByRole("button", { name: "Delete trigger" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Go?" });
  expect(within(dialog).getByText("Checking which pages use it…")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Delete trigger" }).hasAttribute("disabled")).toBe(true);
  expect(within(dialog).queryByRole("button", { name: "Turn off instead" })).toBeNull();
  counted({ forms: 1, others: 0, built: 0 });
  expect(await within(dialog).findByText("1 form on a page starts it, and is deleted with it.")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Delete trigger" }).hasAttribute("disabled")).toBe(false);
});

test("TriggerSheet turns on a schedule made off, which has no next run yet", async () => {
  const review = triggerRow({ id: "review", kind: "schedule", enabled: false, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } });
  expect(review).not.toHaveProperty("nextFireAt");
  fake.triggers.update.mockResolvedValue(review);
  const { user } = mount(review);
  await user.click(screen.getByRole("switch", { name: "Off" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ id: "review", enabled: true, config: review.config });
});

test("TriggerSheet doesn't save while the schedule shown can't be saved", async () => {
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  await user.click(screen.getByRole("radio", { name: "Custom" }));
  await user.clear(screen.getByLabelText("Cron"));
  await user.type(screen.getByLabelText("Cron"), "invalid");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create).not.toHaveBeenCalled();
  expect(screen.getByText("Fix the schedule first")).toBeTruthy();
});

test("TriggerSheet starts a schedule in a timezone schedules accept, whatever the browser's", async () => {
  // A browser whose zone schedules can't read.
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "Mars/Olympus" } as Intl.ResolvedDateTimeFormatOptions);
  fake.triggers.create.mockResolvedValue(triggerRow());
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  expect(screen.queryByText("Unknown timezone.")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "schedule", timezone: "UTC" } });
});

test("TriggerSheet starts a schedule in the time zone the workspace's budgets count in, and otherwise in the browser's", async () => {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "Asia/Tokyo" } as Intl.ResolvedDateTimeFormatOptions);
  fake.triggers.create.mockResolvedValue(triggerRow());
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  expect(screen.getByLabelText<HTMLInputElement>("Timezone").value).toBe("Asia/Tokyo");
  cleanup();

  fake.spending.workspace.mockResolvedValue({ timeZone: "America/Denver", timeZoneSet: true } as never);
  const set = mount().user;
  // Not before that zone is read: the browser's would stay.
  expect(screen.getByRole<HTMLButtonElement>("radio", { name: "Schedule" }).disabled).toBe(true);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("radio", { name: "Schedule" }).disabled).toBe(false));
  await set.type(screen.getByLabelText("Name"), "Morning mail");
  await set.click(screen.getByRole("radio", { name: "Schedule" }));
  await set.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "schedule", timezone: "America/Denver" } });
});

const clients = tableRow({ id: "tbl_1", name: "Clients", primitive: true, rowCount: 2 });
const field = (id: string, name: string) => ({ id, tableId: "tbl_1", name, type: "text" as const, choices: [], position: 0, referencesTableId: null });
const clientFields = tableView({ id: "tbl_1", name: "Clients", fields: [field("fld_name", "Name"), field("fld_city", "City")] });

test("TriggerSheet adds conditions to a table-change trigger, says in one sentence when it starts, and shows one that broke", async () => {
  fake.jobs.tryChanges.mockResolvedValue([]);
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([clients]);
  const status = { ...field("fld_status", "Status"), type: "single-select" as const, choices: [{ id: "ok", label: "Approved", color: "green" }] };
  fake.tables.get.mockResolvedValue(tableView({ id: "tbl_1", name: "Clients", fields: [field("fld_name", "Name"), status] }) as never);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Approved");
  await user.type(screen.getByLabelText("Instructions"), "Pay it.");
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  await user.selectOptions(screen.getByLabelText("Table"), "tbl_1");
  await user.click(await screen.findByRole("checkbox", { name: "Any field" }));
  await user.click(screen.getByRole("checkbox", { name: "Status" }));
  expect(screen.getByText("No condition: every change above starts a Job.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add condition" }));
  expect(fake.triggers.create).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText("Filter field"), "fld_status");
  await user.selectOptions(screen.getByLabelText("Filter value"), "Approved");
  expect(screen.getByText("Starts a Job when a row of Clients is changed (a change to Status), but only if Status is Approved.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({
    config: {
      kind: "primitive",
      tableId: "tbl_1",
      operations: ["updated"],
      fields: ["fld_status"],
      conditions: [{ fieldId: "fld_status", op: "is", value: "Approved" }],
    },
  });
  cleanup();

  const broken = JSON.stringify({ key: "data.query.fieldGone" });
  mount(
    triggerRow({
      kind: "primitive",
      config: { kind: "primitive", tableId: "tbl_1", operations: ["updated"], conditions: [{ fieldId: "fld_gone", op: "empty" }] },
      conditionProblem: broken,
    } as never),
  );
  expect((await screen.findByRole("alert")).textContent).toContain("A condition no longer fits the table");
  // The deleted field is said, never shown as another of the table's.
  expect(screen.getByText("A deleted field")).toBeTruthy();
});

test("TriggerSheet sets what a Job must leave behind: a row in a table, the row that started it; one that broke says so", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  const reminders = tableRow({ id: "tbl_r", name: "Reminders" });
  fake.tables.list.mockResolvedValue([clients, reminders]);
  const status = { ...field("fld_status", "Status"), type: "single-select" as const, choices: [{ id: "ok", label: "Sent", color: "green" }] };
  fake.tables.get.mockResolvedValue(tableView({ id: "tbl_1", name: "Clients", fields: [field("fld_name", "Name"), status] }) as never);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Remind");
  await user.type(screen.getByLabelText("Instructions"), "Add a reminder.");
  // A chat has no check.
  expect(screen.queryByRole("group", { name: "Done when" })).toBeNull();
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  await user.selectOptions(screen.getByLabelText("Table"), "tbl_1");
  const check = screen.getByRole("group", { name: "Done when" });
  expect(check.getAttribute("aria-describedby")).toBe("trigger-done-when-hint");
  await user.selectOptions(within(check).getByLabelText("It added or changed a row in"), "tbl_r");
  await user.click(await within(check).findByRole("button", { name: "Add a check on the row" }));
  await user.selectOptions(within(check).getByLabelText("Filter field"), "fld_status");
  await user.selectOptions(within(check).getByLabelText("Filter value"), "Sent");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({
    doneWhen: { wroteIn: "tbl_r", rowMeets: [{ fieldId: "fld_status", op: "is", value: "Sent" }] },
  });
  cleanup();

  // A button's Jobs have no row: only the table is checked; a check a deletion broke is said, and kept as it is when saving.
  fake.triggers.update.mockResolvedValue(triggerRow());
  const saved = triggerRow({ doneWhen: { wroteIn: "tbl_gone" }, doneWhenProblem: JSON.stringify({ key: "triggers.doneWhen.tableGone" }) } as never);
  const { user: again } = mount(saved);
  expect((await screen.findByRole("alert")).textContent).toBe("This check is skipped until you fix it. Its table was deleted.");
  await again.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).not.toHaveProperty("doneWhen");
  // The deleted table is listed as such, so that "No table to check" clears the check.
  const wrote = within(screen.getByRole("group", { name: "Done when" })).getByLabelText<HTMLSelectElement>("It added or changed a row in");
  expect(wrote.selectedOptions[0]!.textContent).toBe("A deleted table");
  await again.selectOptions(wrote, "");
  await again.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[1]![0]).toMatchObject({ doneWhen: null });
});

test("TriggerSheet sets a command that must pass on the branch; half of one is refused, never dropped", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([]);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Fix");
  await user.type(screen.getByLabelText("Instructions"), "Fix the bug.");
  await user.click(screen.getByRole("radio", { name: "Button" }));
  const passes = within(screen.getByRole("group", { name: "Done when" })).getByRole("group", { name: "A command passes on the branch" });
  await user.type(within(passes).getByLabelText("Command"), " npm test ");
  await user.type(within(passes).getByLabelText("Repository"), "https://github.com/owner/repository");
  await user.type(within(passes).getByLabelText("Time limit, in minutes"), "5");
  // No branch yet: refused, never saved without its command.
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(await screen.findByText("Fill in the command, the repository and the branch of Done when's command, or clear all three.")).toBeTruthy();
  expect(fake.triggers.create).not.toHaveBeenCalled();
  await user.type(within(passes).getByLabelText("Branch"), "main");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls.at(-1)![0]).toMatchObject({
    doneWhen: { passes: { command: "npm test", repository: "https://github.com/owner/repository", branch: "main", minutes: 5 } },
  });
});

test("TriggerSheet checks the branch the Job publishes in place of a named one", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([]);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Fix");
  await user.type(screen.getByLabelText("Instructions"), "Fix the bug.");
  await user.click(screen.getByRole("radio", { name: "Button" }));
  const passes = within(screen.getByRole("group", { name: "Done when" })).getByRole("group", { name: "A command passes on the branch" });
  await user.type(within(passes).getByLabelText("Command"), "npm test");
  await user.type(within(passes).getByLabelText("Repository"), "https://github.com/owner/repository");
  await user.type(within(passes).getByLabelText("Branch"), "main");
  await user.selectOptions(within(passes).getByLabelText("Which branch"), "published");
  // No branch to name any more, and the hint says which commit is checked.
  expect(within(passes).queryByLabelText("Branch")).toBeNull();
  expect(within(passes).getByText(/the commit the Job's own publish_branch sent/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls.at(-1)![0]).toMatchObject({
    doneWhen: { passes: { command: "npm test", repository: "https://github.com/owner/repository", published: true } },
  });
  expect((fake.triggers.create.mock.calls.at(-1)![0] as { doneWhen: { passes: object } }).doneWhen.passes).not.toHaveProperty("branch");
});

test("TriggerSheet creates a table-change trigger on a primitive table: its changes, its fields and its hour's cap", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([clients, { ...clients, id: "tbl_2", name: "Notes", primitive: false }]);
  fake.tables.get.mockResolvedValue(clientFields);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "New clients");
  await user.type(screen.getByLabelText("Instructions"), "Welcome them.");
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  // Only primitive tables are offered, and Questions and Approvals.
  expect(
    within(screen.getByLabelText("Table"))
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Pick a table", "Another agent's Job", "Clients"]);
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(screen.getByRole("alert").textContent).toBe("Pick the table whose changes start the Job");
  await user.selectOptions(screen.getByLabelText("Table"), "tbl_1");
  await user.click(screen.getByRole("checkbox", { name: "A row is created" }));
  await user.click(await screen.findByRole("checkbox", { name: "Any field" }));
  await user.click(screen.getByRole("checkbox", { name: "City" }));
  await user.clear(screen.getByLabelText("At most, Jobs an hour"));
  await user.type(screen.getByLabelText("At most, Jobs an hour"), "10");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toEqual({
    agentId: "agent_1",
    name: "New clients",
    instructions: "Welcome them.",
    concurrency: "parallel",
    rateCap: 10,
    config: { kind: "primitive", tableId: "tbl_1", operations: ["updated", "created"], fields: ["fld_city"] },
  });
});

test("TriggerSheet's table picker offers no Questions and Approvals: they start no Job", async () => {
  fake.tables.list.mockResolvedValue([clients]);
  const { user } = mount();
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  const options = Array.from(screen.getByLabelText<HTMLSelectElement>("Table").options).map((o) => o.value);
  expect(options).toContain(clients.id);
  expect(options).not.toContain("interaction");
});

test("TriggerSheet creates a trigger on other agents' Jobs, with their operations and no fields", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([clients]);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Failures");
  await user.type(screen.getByLabelText("Instructions"), "Look into it.");
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  await user.selectOptions(screen.getByLabelText("Table"), "job");
  // Read with the choice: a private conversation's Jobs never fire it.
  const scope = screen.getByText("Only the workspace's Jobs and shared conversations. A private conversation's Jobs never fire it.");
  expect(screen.getByLabelText("Table").getAttribute("aria-describedby")).toBe(scope.id);
  expect(screen.queryByRole("checkbox", { name: "A row is changed" })).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "One fails or is stopped" }));
  await user.click(screen.getByRole("checkbox", { name: "One finishes" }));
  expect(screen.queryByRole("checkbox", { name: "Any field" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "primitive", tableId: "job", operations: ["failed", "finished"] } });
  expect(fake.tables.get).not.toHaveBeenCalled();
});

test("TriggerSheet drops the field filter with row changes", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "New clients");
  await user.type(screen.getByLabelText("Instructions"), "Welcome them.");
  await user.click(screen.getByRole("radio", { name: "Table change" }));
  await user.selectOptions(screen.getByLabelText("Table"), "tbl_1");
  await user.click(await screen.findByRole("checkbox", { name: "Any field" }));
  await user.click(screen.getByRole("checkbox", { name: "A row is created" }));
  await user.click(screen.getByRole("checkbox", { name: "A row is changed" }));
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "primitive", tableId: "tbl_1", operations: ["created"] } });
  expect(fake.triggers.create.mock.calls[0]![0].config).not.toHaveProperty("fields");
});

test("TriggerSheet edits a table-change trigger as one, and shows what its latest events did", async () => {
  fake.triggers.update.mockResolvedValue(triggerRow());
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields);
  const trigger = {
    id: "trigger_1",
    agentId: "agent_1",
    name: "On change",
    kind: "primitive",
    enabled: true,
    instructions: "Look.",
    concurrency: "parallel",
    rateCap: 60,
    config: { kind: "primitive", tableId: "tbl_1", operations: ["deleted"] },
    lastFires: [],
    lastEvents: [
      { eventId: "evt_3", at: new Date(), status: "stopped", message: JSON.stringify({ key: "spending.stoppedAtBudget" }) },
      { eventId: "evt_2", at: new Date(), status: "stopped", message: "Stopped at a checkpoint" },
      { eventId: "evt_1", at: new Date(), status: "out-of-scope", message: "The agent may no longer read this table" },
    ],
  };
  const { user } = mount(trigger);
  // The kinds of trigger, not the Take next choice of how its rows start Jobs.
  const kinds = screen.getAllByRole("radio").filter((r) => r.getAttribute("name") !== "trigger-take-mode");
  expect(kinds.map((r) => r.textContent)).toEqual(["Table change"]);
  const recent = screen.getByRole("list", { name: "Recent" }).textContent;
  expect(recent).toContain("Stopped: its work was declined at a checkpoint");
  // One a person dropped while a budget held it says so instead.
  expect(recent).toContain("Stopped: its work was stopped at a budget");
  expect(recent).toContain("Skipped: the agent may not read this");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toEqual({
    id: "trigger_1",
    name: "On change",
    instructions: "Look.",
    concurrency: "parallel",
    enabled: true,
    rateCap: 60,
    config: { kind: "primitive", tableId: "tbl_1", operations: ["deleted"] },
  });
});

test("TriggerSheet creates a poll trigger on an action a poll may read: its arguments, its paths, its interval and its hour's cap", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([
    pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true }),
    pollAction({ name: "send", readOnly: false, allowed: false, pollable: false }),
  ]);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "New mail");
  await user.type(screen.getByLabelText("Instructions"), "Triage it.");
  await user.click(screen.getByRole("radio", { name: "Poll" }));
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(screen.getByRole("alert").textContent).toBe("Pick the tool and the action a poll reads");
  await user.selectOptions(await screen.findByLabelText("Tool"), "tool_mail");
  const action = await screen.findByLabelText("Action");
  await screen.findByRole("option", { name: "list_mail" });
  expect(screen.queryByRole("option", { name: "send" })).toBeNull();
  await user.selectOptions(action, "list_mail");
  const args = screen.getByLabelText("Arguments (JSON)");
  await user.clear(args);
  await user.type(args, "not json");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(screen.getByRole("alert").textContent).toBe("The arguments aren't JSON");
  await user.clear(args);
  await user.paste('{"filter":"receivedDateTime gt {{lastPoll}}"}');
  await user.type(screen.getByLabelText("Items at"), "value");
  const every = screen.getByLabelText("Every (minutes)");
  await user.clear(every);
  await user.type(every, "10");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toEqual({
    agentId: "agent_1",
    name: "New mail",
    instructions: "Triage it.",
    concurrency: "parallel",
    rateCap: 60,
    config: {
      kind: "poll",
      toolId: "tool_mail",
      action: "list_mail",
      arguments: { filter: "receivedDateTime gt {{lastPoll}}" },
      itemsPath: "value",
      idPath: "id",
      interval: 600,
    },
  });
});

test("TriggerSheet edits a poll trigger as one, and shows what its latest polls found", async () => {
  fake.triggers.update.mockResolvedValue(triggerRow());
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true })]);
  const config = { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: { top: 10 }, itemsPath: "value", idPath: "id", interval: 300 };
  const { user } = mount({
    id: "trigger_1",
    agentId: "agent_1",
    name: "New mail",
    kind: "poll",
    enabled: true,
    instructions: "Triage it.",
    concurrency: "parallel",
    rateCap: 5,
    config,
    lastFires: [],
    lastEvents: [],
    lastPolls: [
      {
        at: new Date("2026-11-12T09:05:00Z"),
        status: "polled",
        found: 3,
        fresh: 1,
        message: "1 item(s) without an id at “id” left out",
        items: [
          { itemId: "m3", status: "started", runId: "run_1" },
          // Waiting: it names the budget the scheduler stored as its holder.
          { itemId: "m4", status: "deferred", message: JSON.stringify({ key: "spending.waitingAt.workspace" }) },
        ],
      },
      { at: new Date("2026-11-12T09:00:00Z"), status: "skipped", found: 0, fresh: 0, message: "The agent doesn't have this tool", items: [] },
      {
        at: new Date("2026-11-12T08:55:00Z"),
        status: "failed",
        found: 10,
        fresh: 0,
        message: JSON.stringify({ key: "engine.poll.firstCutShort", values: { lastPoll: "{{lastPoll}}" } }),
        items: [],
      },
    ],
  });
  expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull();
  const polls = screen.getByRole("list", { name: "Latest polls" });
  expect(polls.textContent).toContain("3 item(s), 1 new (1 item(s) without an id at “id” left out)");
  expect(polls.textContent).toContain("m3");
  expect(polls.textContent).toContain("Waiting: the workspace reached its budget");
  expect(polls.textContent).toContain("Skipped: The agent doesn't have this tool");
  expect(polls.textContent).toContain("Add {{lastPoll}} to the arguments, or narrow the query.");
  await screen.findByRole("option", { name: "list_mail" });
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ id: "trigger_1", rateCap: 5, enabled: true, config });
});

test("TriggerSheet checks a poll's settings as they stand: what it found and one item, gone once a setting changes, or what is wrong", async () => {
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true })]);
  const since = new Date("2026-11-11T09:00:00Z");
  fake.triggers.checkPoll.mockResolvedValueOnce({
    since,
    ok: true,
    found: 2,
    noId: 1,
    tooLarge: 1,
    more: true,
    item: '{"id":"m1","subject":"Invoice 12"}',
    itemId: "m1",
  });
  fake.triggers.checkPoll.mockResolvedValueOnce({ since, ok: false, message: JSON.stringify({ key: "tools.poll.noList", values: { path: "items" } }) });
  const config = { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: { top: 10 }, itemsPath: "value", idPath: "id", interval: 300 };
  const { user } = mount({ ...(triggerRow() as object), id: "trigger_1", kind: "poll", config, lastPolls: [] });
  await screen.findByRole("option", { name: "list_mail" });
  await user.click(screen.getByRole("button", { name: "Check" }));
  expect(fake.triggers.checkPoll.mock.calls[0]![0]).toEqual({ agentId: "agent_1", triggerId: "trigger_1", config });
  const status = screen.getByRole("status", { name: "Check result" });
  await waitFor(() => expect(status.textContent).toContain("2 items since"));
  expect(status.textContent).toContain("1 more has no id and would start nothing.");
  expect(status.textContent).toContain("1 of them is over 256 KiB: it would start no Job.");
  expect(status.textContent).toContain("The check reads the first page only");
  expect(status.textContent).toContain('"subject": "Invoice 12"');
  await user.clear(screen.getByLabelText("Items at"));
  expect(status.textContent).toBe("");
  await user.type(screen.getByLabelText("Items at"), "items");
  await user.click(screen.getByRole("button", { name: "Check" }));
  await waitFor(() => expect(status.textContent).toContain("The result has no list at “items”."));
  // Arguments that aren't a JSON object are refused here, and the server isn't called.
  const args = screen.getByLabelText("Arguments (JSON)");
  for (const typed of ["{{not json", "[[1]"]) {
    await user.clear(args);
    await user.type(args, typed);
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(status.textContent).toBe("The arguments are a JSON object: { … }");
  }
  expect(fake.triggers.checkPoll).toHaveBeenCalledTimes(2);
  expect(fake.triggers.create).not.toHaveBeenCalled();
});

test("TriggerSheet tries a saved schedule now, and a poll on the item a check showed, then opens the Job", async () => {
  fake.jobs.try.mockResolvedValue({ runId: "run_9" });
  const schedule = triggerRow({
    kind: "schedule",
    enabled: false,
    tryRefused: null,
    config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
  } as never);
  const { user } = mount(schedule);
  const tryNow = screen.getByRole("button", { name: "Try it now" });
  expect(tryNow.getAttribute("aria-describedby")).toBeTruthy();
  await user.click(tryNow);
  expect(fake.jobs.try.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1" });
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_9" } }));
  cleanup();

  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true })]);
  fake.triggers.checkPoll.mockResolvedValueOnce({
    since: new Date(),
    ok: true,
    found: 1,
    noId: 0,
    tooLarge: 0,
    more: false,
    item: '{"id":"m2"}',
    itemId: "m2",
  });
  const config = { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 };
  const again = mount({ ...(triggerRow() as object), kind: "poll", enabled: false, tryRefused: null, config, lastPolls: [] });
  await screen.findByRole("option", { name: "list_mail" });
  expect(screen.queryByRole("button", { name: "Try it on this item" })).toBeNull();
  await again.user.click(screen.getByRole("button", { name: "Check" }));
  await again.user.click(await screen.findByRole("button", { name: "Try it on this item" }));
  expect(fake.jobs.try.mock.calls[1]![0]).toEqual({ triggerId: "trigger_1", itemId: "m2" });
  // Settings changed and not saved: the check shows them, and a trial, which reads the saved poll, isn't offered.
  fake.triggers.checkPoll.mockResolvedValueOnce({
    since: new Date(),
    ok: true,
    found: 1,
    noId: 0,
    tooLarge: 0,
    more: false,
    item: '{"id":"m3"}',
    itemId: "m3",
  });
  await again.user.type(screen.getByLabelText("Items at"), "s");
  await again.user.click(screen.getByRole("button", { name: "Check" }));
  await waitFor(() => expect(screen.getByRole("status", { name: "Check result" }).textContent).toContain('"m3"'));
  expect(screen.queryByRole("button", { name: "Try it on this item" })).toBeNull();
});

test("TriggerSheet tries a saved Table change on a recorded change picked from those it would start a Job for", async () => {
  fake.jobs.try.mockResolvedValue({ runId: "run_9" });
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields as never);
  const at = new Date("2026-12-20T10:00:00Z");
  fake.jobs.tryChanges.mockResolvedValue([
    { eventId: "evt_2", at, operation: "updated", row: "Acme", fields: ["City"] },
    { eventId: "evt_1", at, operation: "created", row: null, fields: [] },
  ]);
  const config = { kind: "primitive", tableId: "tbl_1", operations: ["created", "updated"] };
  const { user } = mount(triggerRow({ kind: "primitive", enabled: false, tryRefused: null, config } as never));
  const change = await screen.findByLabelText("Change");
  expect(screen.getByRole("option", { name: /Changed · Acme \(City\)/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /Added · a row now deleted or unnamed/ })).toBeTruthy();
  expect(document.getElementById(change.getAttribute("aria-describedby")!)!.textContent).toContain("meets its conditions now");
  await user.selectOptions(change, "evt_1");
  await user.click(screen.getByRole("button", { name: "Try it on this change" }));
  expect(fake.jobs.try.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", eventId: "evt_1" });
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_9" } }));
  cleanup();

  fake.jobs.tryChanges.mockResolvedValue([]);
  mount(triggerRow({ kind: "primitive", enabled: false, tryRefused: null, config } as never));
  expect(await screen.findByText(/No recorded change of this table fits this trigger yet/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try it on this change" })).toBeNull();
});

test("TriggerSheet shows Try it off, with the reason, where the agent can't run a trial", async () => {
  const refused = JSON.stringify({ key: "triggers.try.personalOnly" });
  mount(triggerRow({ kind: "schedule", tryRefused: refused, config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } } as never));
  const tryNow = screen.getByRole("button", { name: "Try it now" });
  expect((tryNow as HTMLButtonElement).disabled).toBe(true);
  expect(document.getElementById(tryNow.getAttribute("aria-describedby")!)!.textContent).toContain("personal subscription");
});

test("TriggerSheet › on hold, changing what a poll reads says that what waits is dropped; its other settings don't", async () => {
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true })]);
  const { user } = mount(
    triggerRow({
      kind: "poll",
      config: { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: { top: 10 }, itemsPath: "value", idPath: "id", interval: 300 },
      heldAt: new Date("2026-11-12T09:12:00Z"),
      waiting: 2,
      lastPolls: [{ at: new Date("2026-11-12T09:15:00Z"), status: "polled", found: 1, fresh: 1, items: [{ itemId: "m4", status: "deferred" }] }],
    }),
  );
  expect(screen.getByRole("list", { name: "Latest polls" }).textContent).toContain("Waiting: the trigger is on hold");
  await user.type(screen.getByLabelText("Name"), " again");
  expect(screen.queryByText(/^Saving drops/)).toBeNull();
  await user.type(screen.getByLabelText("Items at"), ".list");
  expect(screen.getByText("Saving drops the 2 items that wait: they were found under the former settings, and start no Job.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ config: { itemsPath: "value.list" }, expected: 2 });
});

test("TriggerSheet › on hold, a table change that watches less says what waits may be dropped and sends the number shown; one that watches more doesn't", async () => {
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields);
  fake.triggers.update.mockRejectedValue(new Error("More arrived"));
  const { user } = mount(
    triggerRow({ kind: "primitive", config: { kind: "primitive", tableId: "tbl_1", operations: ["created"] }, heldAt: new Date(), waiting: 3 }),
  );
  const [created, , deleted] = screen.getAllByRole("checkbox");
  const save = screen.getByRole("button", { name: "Save" });
  await user.click(deleted!);
  expect(screen.queryByText(/saving drops/)).toBeNull();
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ config: { operations: ["created", "deleted"] } });
  expect(fake.triggers.update.mock.lastCall![0]).not.toHaveProperty("expected");
  await user.click(created!);
  expect(screen.getByText("3 changes wait: saving drops those the new settings no longer match, and they start no Job.")).toBeTruthy();
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ config: { operations: ["deleted"] }, expected: 3 });
});

test("TriggerSheet › on hold, a change trigger switched to Take next says the changes waiting go and sends the number shown", async () => {
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields);
  fake.triggers.listCount.mockResolvedValue({ rows: 3 });
  fake.triggers.update.mockRejectedValue(new Error("More arrived"));
  const { user } = mount(
    triggerRow({ kind: "primitive", config: { kind: "primitive", tableId: "tbl_1", operations: ["created", "updated"] }, heldAt: new Date(), waiting: 2 }),
  );
  expect(screen.queryByText(/saving drops/)).toBeNull();
  await user.click(screen.getByText("Take next", { exact: true }));
  expect(screen.getByText(/^2 changes wait: saving drops/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ expected: 2 });
});

test("TriggerSheet › on hold, a Take next list switched back to each change says its waiting rows go and sends the number shown", async () => {
  fake.tables.list.mockResolvedValue([clients]);
  fake.tables.get.mockResolvedValue(clientFields);
  fake.triggers.listCount.mockResolvedValue({ rows: 3 });
  fake.triggers.update.mockRejectedValue(new Error("More arrived"));
  const { user } = mount(
    triggerRow({
      kind: "primitive",
      config: { kind: "primitive", tableId: "tbl_1", operations: ["created", "updated"], take: {} },
      heldAt: new Date(),
      waiting: 3,
    }),
  );
  expect(screen.queryByText(/saving drops/)).toBeNull();
  await user.click(screen.getByText("Each change", { exact: true }));
  expect(screen.getByText(/^3 changes wait: saving drops/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ expected: 3 });
});

test.each([
  { missed: true, expected: 1 },
  { missed: false, expected: 0 },
])("TriggerSheet › on hold, another schedule says it drops the run missed, if any, and sends that number (missed: $missed)", async ({ missed, expected }) => {
  fake.triggers.update.mockRejectedValue(new Error("More arrived"));
  const { user } = mount(
    triggerRow({
      kind: "schedule",
      config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      heldAt: new Date(),
      waiting: 0,
      nextFireAt: new Date(Date.now() + (missed ? -1 : 1) * 3_600_000),
    }),
  );
  const save = screen.getByRole("button", { name: "Save" });
  await user.type(screen.getByLabelText("Name"), " again");
  expect(screen.queryByText(/saving drops/)).toBeNull();
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).not.toHaveProperty("expected");
  await user.click(screen.getByRole("radio", { name: "Weekdays" }));
  expect(screen.queryAllByText("1 run waits, for the time this schedule missed: saving drops it, and it starts no Job.")).toHaveLength(expected);
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ config: { cron: "0 9 * * 1-5" }, expected });
});

/** A plugin's poll on hold, its settings changed by its owner. */
const heldPluginPoll = (waiting: number) =>
  triggerRow({
    id: "trigger_1",
    kind: "poll",
    config: { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: {}, itemsPath: "", idPath: "id", interval: 300 },
    heldAt: new Date(),
    waiting,
    plugin: { id: "plugin_1", name: "law-firm" },
    overridden: ["name", "config"],
  } as never);

test.each([
  { button: "Reset When it fires to the plugin's", act: fake.plugins.resetOverride, sent: { kind: "trigger", id: "trigger_1", field: "config" } },
  { button: "Take the plugin's", act: fake.plugins.resolveConflict, sent: { id: "c1", choice: "plugin", reviewed: "r1" } },
])("TriggerSheet › on hold, $button asks before it drops what waits, and sends the number shown", async ({ button, act, sent }) => {
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([]);
  const mine = heldPluginPoll(3).config;
  fake.plugins.conflicts.mockResolvedValue([
    { id: "c1", field: "config", status: "open", mine, next: { ...mine, itemsPath: "value" }, merged: null, reviewed: "r1", approvalId: null },
  ]);
  act.mockRejectedValueOnce(Object.assign(new Error("More arrived"), { code: "CONFLICT" }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const sheet = (waiting: number) => (
    <QueryClientProvider client={client}>
      <TriggerSheet agentId="agent_1" trigger={heldPluginPoll(waiting) as never} onClose={onClose} />
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  const { rerender } = render(sheet(3));
  await user.click(await screen.findByRole("button", { name: button }));
  let dialog = await screen.findByRole("dialog", { name: "Drop 3 waiting?" });
  expect(within(dialog).getByText("They start no Job and can't be brought back.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Keep them" }));
  expect(screen.queryByRole("dialog", { name: "Drop 3 waiting?" })).toBeNull();
  expect(act).not.toHaveBeenCalled();
  // More arrived meanwhile: refused, said in the dialog, beside the new number once read again.
  await user.click(screen.getByRole("button", { name: button }));
  dialog = await screen.findByRole("dialog", { name: "Drop 3 waiting?" });
  await user.click(within(dialog).getByRole("button", { name: "Drop 3" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("More arrived");
  rerender(sheet(5));
  act.mockResolvedValue({ ok: true, overridden: [] });
  await user.click(within(dialog).getByRole("button", { name: "Drop 5" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(act.mock.calls.map(([input]) => input)).toEqual([
    { ...sent, expected: 3 },
    { ...sent, expected: 5 },
  ]);
});

test("TriggerSheet › on hold, resetting another field, or the settings with nothing waiting, asks nothing", async () => {
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([]);
  fake.plugins.conflicts.mockResolvedValue([]);
  fake.plugins.resetOverride.mockResolvedValue({ overridden: [] });
  const { user } = mount(heldPluginPoll(3));
  await user.click(screen.getByRole("button", { name: "Reset Name to the plugin's" }));
  expect(fake.plugins.resetOverride.mock.lastCall![0]).toEqual({ kind: "trigger", id: "trigger_1", field: "name" });
  cleanup();
  const none = mount(heldPluginPoll(0));
  await none.user.click(screen.getByRole("button", { name: "Reset When it fires to the plugin's" }));
  expect(fake.plugins.resetOverride.mock.lastCall![0]).toEqual({ kind: "trigger", id: "trigger_1", field: "config", expected: 0 });
});

test("TriggerSheet fills a poll from the catalog preset of the tool picked, continuation included", async () => {
  fake.triggers.create.mockResolvedValue(triggerRow());
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry({ toolId: "tool_outlook", name: "Outlook", kind: "runner" })] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list-mail-folder-messages", readOnly: true, allowed: true, pollable: true })]);
  fake.tools.list.mockResolvedValue([toolRow({ id: "tool_outlook", name: "Outlook", kind: "runner", catalogId: "microsoft-365" })]);
  const preset = {
    action: "list-mail-folder-messages",
    arguments: { mailFolderId: "inbox", filter: "receivedDateTime ge {{lastPoll}}" },
    itemsPath: "value",
    idPath: "id",
    continuation: { path: "@odata.nextLink", argument: "skiptoken" },
  };
  fake.tools.catalog.mockResolvedValue([
    {
      id: "microsoft-365",
      group: "mail",
      name: "Microsoft 365 mail",
      description: "",
      kind: "runner",
      server: { command: "npx", args: [], env: [] },
      poll: preset,
    },
  ]);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "New mail");
  await user.click(screen.getByRole("radio", { name: "Poll" }));
  await screen.findByRole("option", { name: "Outlook" });
  await vi.waitFor(() => expect(fake.tools.catalog).toHaveBeenCalled());
  await user.selectOptions(screen.getByLabelText("Tool"), "tool_outlook");
  await screen.findByText(/Filled in from the tool's catalog entry/);
  expect(screen.getByText(/Pages through the result/).textContent).toContain("@odata.nextLink");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "poll", toolId: "tool_outlook", interval: 300, ...preset } });
});

test("a plugin's trigger has no Delete, and a reset that fails says so", async () => {
  fake.plugins.resetOverride.mockRejectedValue(new Error("refused"));
  const trigger = {
    id: "trigger_1",
    agentId: "agent_1",
    name: "Go",
    kind: "manual",
    enabled: true,
    instructions: "Mine.",
    concurrency: "parallel",
    rateCap: 60,
    config: { kind: "manual", placement: "button" },
    lastFires: [],
    lastEvents: [],
    lastPolls: [],
    plugin: { id: "plugin_1", name: "law-firm" },
    overridden: ["instructions", "doneWhen"],
  };
  const { user } = mount(trigger);
  expect(screen.getByText(/It is law-firm's/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reset Done when to the plugin's" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete trigger" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Reset What the agent is told to the plugin's" }));
  expect(fake.plugins.resetOverride.mock.calls[0]![0]).toEqual({ kind: "trigger", id: "trigger_1", field: "instructions" });
  expect((await screen.findByRole("alert")).textContent).toContain("Could not reset the field");
});

test("a plugin's trigger › a field reset to the plugin's value changes alone, and the sheet stays with what is typed", async () => {
  const mine = {
    ...triggerRow({ id: "trigger_1", name: "Go", instructions: "Short.", rateCap: 5, config: { kind: "schedule", cron: "30 7 * * *", timezone: "UTC" } }),
    kind: "schedule",
    plugin: { id: "plugin_1", name: "law-firm" },
    overridden: ["name", "config"],
  };
  const { user, onClose, client } = mount(mine);
  await user.type(screen.getByLabelText("Instructions"), " And long.");
  let saved = mine;
  // The list reads its triggers again before the reset answers.
  const reset = (change: object) => {
    saved = { ...saved, ...change };
    fake.plugins.resetOverride.mockImplementation(async () => {
      client.setQueryData(orpc.triggers.list.queryKey({ input: { agentId: "agent_1" } }), [saved] as never);
      return { overridden: [] };
    });
  };
  reset({ name: "The plugin's" });
  await user.click(screen.getByRole("button", { name: "Reset Name to the plugin's" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("The plugin's"));
  reset({ config: { kind: "schedule", cron: "15 6 * * *", timezone: "UTC" } });
  await user.click(screen.getByRole("button", { name: /^Reset (?!Name).* to the plugin's$/ }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Time").value).toBe("06:15"));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe("Short. And long.");
  expect(onClose).not.toHaveBeenCalled();
});

test("TriggerSheet › an existing trigger's Spending section comes after its common fields, and says it applies at once", async () => {
  fake.spending.trigger.mockResolvedValue(
    spendingRead({
      budget: {
        cents: 1000,
        period: "day",
        spend: { estimatedMicros: 8_100_000, subscriptionMicros: 0 },
        limitMicros: 10_000_000,
        leftMicros: 1_900_000,
        reached: false,
        reachedAt: null,
        resetsAt: new Date(2026, 11, 5),
        waiting: null,
      },
      jobLimit: { cents: null, agentCents: 300, workspaceCents: 500 },
    }),
  );
  mount(triggerRow({ id: "trigger_1", name: "New mail", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } as never }));
  const section = await screen.findByRole("group", { name: "Spending" });
  // After the instructions, before the kind's own fields.
  expect(screen.getByLabelText("Instructions").compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(section.textContent).toContain("These apply at once, to Jobs already running.");
  expect(section.textContent).toContain("When it is reached, its schedule waits, then fires once, for its latest time.");
  expect(screen.getByRole("radio", { name: "Agent's limit ($3)" }).getAttribute("aria-checked")).toBe("true");
  expect(fake.spending.trigger).toHaveBeenCalledWith({ triggerId: "trigger_1" }, expect.anything());
});

test("TriggerSheet › no limit per Job on a chat", async () => {
  fake.spending.trigger.mockResolvedValue(spendingRead({ jobLimit: null }));
  mount(triggerRow({ id: "trigger_chat", config: { kind: "manual", placement: "chat" } as never }));
  const chat = await screen.findByRole("group", { name: "Spending" });
  expect(chat.textContent).not.toContain("Limit per Job");
  expect(screen.getByRole("radio", { name: "Per day" })).toBeTruthy();
});

test("TriggerSheet › lowering a budget below this period's spend says so before saving", async () => {
  fake.spending.trigger.mockResolvedValue(
    spendingRead({
      budget: {
        cents: 2000,
        period: "day",
        spend: { estimatedMicros: 12_000_000, subscriptionMicros: 0 },
        limitMicros: 20_000_000,
        leftMicros: 8_000_000,
        reached: false,
        reachedAt: null,
        resetsAt: new Date(2026, 11, 5),
        waiting: null,
      },
    }),
  );
  const { user } = mount(triggerRow({ id: "trigger_1", name: "New mail" }));
  await screen.findByRole("group", { name: "Spending" });
  const [amount] = screen.getAllByRole("textbox").filter((i) => i.getAttribute("aria-labelledby") === "budget-trigger_1");
  await user.clear(amount!);
  await user.type(amount!, "10");
  expect(screen.getByText("New mail has spent $12.00 today. At $10, its work pauses until midnight.")).toBeTruthy();
});

test("recent fires › a change waiting for a budget names the budget the scheduler stored as its holder", async () => {
  fake.tables.list.mockResolvedValue([]);
  // The workspace's budget reads as reached too: the change names its agent's, which holds it.
  fake.spending.trigger.mockResolvedValue(
    spendingRead({
      others: [{ scope: "workspace", period: "month", limitMicros: 50_000_000, leftMicros: 0, reached: true, resetsAt: new Date(2027, 0, 1) }],
    }),
  );
  mount(
    triggerRow({
      id: "trigger_1",
      kind: "primitive",
      config: { kind: "primitive", tableId: "tbl_1", operations: ["created"] } as never,
      lastEvents: [{ eventId: "event_1", at: new Date(2026, 11, 4, 9), status: "deferred", message: JSON.stringify({ key: "spending.waitingAt.agent" }) }],
    }),
  );
  expect(await screen.findByText("Waiting: its agent reached its budget")).toBeTruthy();
  expect(screen.queryByText("Waiting: the workspace reached its budget")).toBeNull();
});

test("TriggerSheet creates a webhook trigger and shows its URL once, then lists deliveries without their content", async () => {
  const created = triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: null, lastDeliveries: [] });
  fake.triggers.create.mockResolvedValue(created);
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo" });
  const { user, onClose } = mount();
  await user.type(screen.getByLabelText("Name"), "Issues");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.type(screen.getByLabelText("Instructions"), "Triage the issue.");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "webhook" }, rateCap: 60 });
  // The sheet stays open on the URL, made once.
  const url = await screen.findByLabelText("Webhook URL");
  expect((url as HTMLInputElement).value).toMatch(/\/hooks\/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo$/);
  expect(fake.triggers.replaceUrl).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
  // Replacing asks first.
  await user.click(screen.getByRole("button", { name: "Replace URL" }));
  expect(screen.getByText(/The current URL stops working at once/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Keep it" }));
  expect(fake.triggers.replaceUrl).toHaveBeenCalledTimes(1);
});

test("TriggerSheet saves a webhook's fields agents may filter on, and refuses one that isn't a path: a line with a space is one path, never two", async () => {
  const created = triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: null, lastDeliveries: [] });
  fake.triggers.create.mockResolvedValue(created);
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo" });
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Pull requests");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.type(screen.getByLabelText("Instructions"), "Review it.");
  const fields = screen.getByLabelText("Fields agents may filter on");
  await user.type(fields, "pull request");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(await screen.findAllByText(/pull request isn.t a field path/)).toBeTruthy();
  expect(fake.triggers.create).not.toHaveBeenCalled();
  await user.clear(fields);
  await user.type(fields, "pull_request.number{Enter}action");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  await waitFor(() => expect(fake.triggers.create).toHaveBeenCalled());
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ config: { kind: "webhook", filterFields: ["pull_request.number", "action"] } });
});

test("TriggerSheet keeps a webhook created off as it was made: shown off, and saved off", async () => {
  const created = triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, enabled: false, webhookUrlAt: null, lastDeliveries: [] });
  fake.triggers.create.mockResolvedValue(created);
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo" });
  fake.triggers.update.mockResolvedValue(created);
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Issues");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.type(screen.getByLabelText("Instructions"), "Triage the issue.");
  await user.click(screen.getByRole("button", { name: "Create, off" }));
  await screen.findByLabelText("Webhook URL");
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Enabled" }).checked).toBe(false);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fake.triggers.update).toHaveBeenCalled());
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ id: "trigger_w", enabled: false });
});

test("TriggerSheet shows an existing webhook's URL only as when it was made, and its deliveries", async () => {
  mount(
    triggerRow({
      kind: "webhook",
      config: { kind: "webhook" },
      webhookUrlAt: new Date("2026-12-01T10:00:00Z"),
      lastDeliveries: [{ itemId: "key:guid-1", at: new Date("2026-12-02T10:00:00Z"), status: "started", bytes: 2150, runId: "run_1" }],
    }),
  );
  expect(screen.queryByLabelText("Webhook URL")).toBeNull();
  expect(screen.getByText(/^Made /)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Started a Job" }).getAttribute("href")).toBe("/settings/workflows/runs/run_1");
  expect(screen.getByText(/2\.1 KB/)).toBeTruthy();
});

test("TriggerSheet copies a new webhook URL, or says to copy it by hand, and replaces it once confirmed", async () => {
  const created = triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: null, lastDeliveries: [] });
  fake.triggers.create.mockResolvedValue(created);
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo" });
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Issues");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.type(screen.getByLabelText("Instructions"), "Triage the issue.");
  await user.clear(screen.getByLabelText("At most, Jobs an hour"));
  await user.type(screen.getByLabelText("At most, Jobs an hour"), "30");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ rateCap: 30 });
  await screen.findByLabelText("Webhook URL");
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("refused"));
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Copied.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Select the URL and copy it.")).toBeTruthy();
  expect(copy).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole("button", { name: "Replace URL" }));
  await user.click(screen.getAllByRole("button", { name: "Replace URL" }).at(-1)!);
  await waitFor(() => expect(fake.triggers.replaceUrl).toHaveBeenCalledTimes(2));
});

test("TriggerSheet shows a webhook trigger's id with a Copy button that says it copied", async () => {
  const { user } = mount(
    triggerRow({ id: "trigger_abc123", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: new Date("2026-12-01T10:00:00Z"), lastDeliveries: [] }),
  );
  expect(screen.getByLabelText<HTMLInputElement>("Trigger id").value).toBe("trigger_abc123");
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(screen.getByRole("button", { name: "Copy trigger id" }));
  expect(copy).toHaveBeenCalledWith("trigger_abc123");
  expect((await screen.findByText("Trigger id copied")).getAttribute("role")).toBe("status");
});

test("TriggerSheet says what each webhook delivery did: waiting, or refused and why", async () => {
  mount(
    triggerRow({
      kind: "webhook",
      config: { kind: "webhook" },
      webhookUrlAt: new Date("2026-12-01T10:00:00Z"),
      lastDeliveries: [
        { itemId: "key:a", at: new Date("2026-12-02T10:00:00Z"), status: "deferred" },
        { itemId: "key:b", at: new Date("2026-12-02T11:00:00Z"), status: "refused", message: JSON.stringify({ key: "spending.waitingAt.agent" }) },
      ],
    }),
  );
  expect(screen.getByText("Waiting: the hour's cap is reached, or a Job is still going")).toBeTruthy();
  expect(screen.getByText(/^Refused: /)).toBeTruthy();
});

test("TriggerSheet sets a webhook's signature check without submitting the sheet, then shows it only as set", async () => {
  const webhook = { kind: "webhook" as const, config: { kind: "webhook" } as never, webhookUrlAt: new Date("2026-12-01T10:00:00Z"), lastDeliveries: [] };
  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  const { user } = mount(triggerRow({ ...webhook, webhookSignature: null }));
  await user.click(screen.getByRole("radio", { name: "GitHub" }));
  await user.type(screen.getByLabelText("Signing secret"), "s3cret{Enter}");
  expect(fake.triggers.setSignature.mock.calls[0]![0]).toEqual({ id: expect.any(String), preset: "github", secret: "s3cret" });
  expect(fake.triggers.update).not.toHaveBeenCalled();
  cleanup();
  const again = mount(triggerRow({ ...webhook, webhookSignature: "github" }));
  expect(screen.getByText("Checks GitHub signatures. Signing secret: set.")).toBeTruthy();
  expect(screen.queryByLabelText("Signing secret")).toBeNull();
  await again.user.click(screen.getByRole("button", { name: "Remove check" }));
  expect(fake.triggers.setSignature.mock.calls[1]![0]).toEqual({ id: expect.any(String), preset: null });
});

test("TriggerSheet › its Save refuses while a signing secret or a spending limit is typed but not saved, and says which", async () => {
  const webhook = { kind: "webhook" as const, config: { kind: "webhook" } as never, webhookUrlAt: new Date("2026-12-01T10:00:00Z"), lastDeliveries: [] };
  fake.triggers.update.mockResolvedValue(triggerRow());
  const { user, onClose } = mount(triggerRow({ id: "trigger_1", ...webhook, webhookSignature: null }));
  await user.click(screen.getByRole("radio", { name: "GitHub" }));
  await user.type(screen.getByLabelText("Signing secret"), "s3cret");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText("The signing secret isn't saved: choose Save secret, or clear it.")).toBeTruthy();
  expect(fake.triggers.update).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole("radiogroup", { name: "Check signatures" })).getByRole("radio", { name: "None" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  cleanup();
  vi.clearAllMocks();

  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  const removed = mount(triggerRow({ id: "trigger_1", ...webhook, webhookSignature: "github" }));
  await removed.user.click(screen.getByRole("button", { name: "Remove check" }));
  expect(
    within(await screen.findByRole("radiogroup", { name: "Check signatures" }))
      .getByRole("radio", { name: "None" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  await removed.user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(removed.onClose).toHaveBeenCalled());
  cleanup();
  vi.clearAllMocks();

  const again = mount(triggerRow({ id: "trigger_1", name: "New mail" }));
  await screen.findByRole("group", { name: "Spending" });
  await again.user.click(screen.getByRole("radio", { name: "Per day" }));
  await again.user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText("The spending limits aren't applied: choose Apply spending limits, or put them back.")).toBeTruthy();
  expect(fake.triggers.update).not.toHaveBeenCalled();
  expect(again.onClose).not.toHaveBeenCalled();
});

test("TriggerSheet › a webhook just created says its signing secret is set once saved", async () => {
  const created = triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: null, lastDeliveries: [], webhookSignature: null });
  fake.triggers.create.mockResolvedValue(created);
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo" });
  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Issues");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  await screen.findByLabelText("Webhook URL");
  await user.click(screen.getByRole("radio", { name: "GitHub" }));
  await user.type(screen.getByLabelText("Signing secret"), "s3cret");
  await user.click(screen.getByRole("button", { name: "Save secret" }));
  expect(await screen.findByText("Checks GitHub signatures. Signing secret: set.")).toBeTruthy();
});

test("TriggerSheet › the signature check offers Standard Webhooks after the other services, and refuses a secret that isn't one under the field", async () => {
  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  const { user } = mount(hook(null));
  const group = screen.getByRole("radiogroup", { name: "Check signatures" });
  expect(
    within(group)
      .getAllByRole("radio")
      .map((r) => r.textContent),
  ).toEqual(["None", "GitHub", "Stripe", "Standard Webhooks", "HMAC (X-Signature)"]);
  await user.click(screen.getByRole("radio", { name: "Standard Webhooks" }));
  expect(screen.getByText("The endpoint's signing secret, starting with whsec_. The sender sends webhook-* or svix-* headers.")).toBeTruthy();
  const field = screen.getByLabelText<HTMLInputElement>("Signing secret");
  await user.type(field, "whsec_short");
  await user.click(screen.getByRole("button", { name: "Save secret" }));
  const words = "That doesn't look like a Standard Webhooks secret. Copy it again from the sender, starting with whsec_.";
  expect(screen.getByRole("alert").textContent).toBe(words);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(field.getAttribute("aria-describedby")!.split(" ")[0]!)!.textContent).toBe(words);
  expect(document.activeElement).toBe(field);
  expect(fake.triggers.setSignature).not.toHaveBeenCalled();
  // Typing again takes the refusal away; the secret is good with or without whsec_.
  await user.clear(field);
  expect(screen.queryByRole("alert")).toBeNull();
  const base64Of24Bytes = "A".repeat(32);
  await user.type(field, `${base64Of24Bytes}{Enter}`);
  expect(fake.triggers.setSignature.mock.calls[0]![0]).toEqual({ id: expect.any(String), preset: "standard", secret: base64Of24Bytes });
});

test("TriggerSheet › with Standard Webhooks checked, the sheet says so and offers Only these events", () => {
  mount(hook("standard"));
  expect(screen.getByText("Checks Standard Webhooks signatures. Signing secret: set.")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Only these events").placeholder).toBe("order.created");
  expect(screen.getByText("The sender's event types, such as order.created. Leave empty for every event.")).toBeTruthy();
});

/** A webhook trigger as the sheet gets it: its saved check, its saved list and what that filtered. */
const hook = (webhookSignature: "github" | "stripe" | "standard" | "hmac" | null, events?: string[], webhookFiltered: unknown[] = []) =>
  triggerRow({
    kind: "webhook",
    config: { kind: "webhook", ...(events ? { events } : {}) },
    webhookUrlAt: new Date("2026-12-01T10:00:00Z"),
    lastDeliveries: [],
    webhookSignature,
    webhookFiltered,
  } as never);

test("TriggerSheet › Only these events saves the names typed, one per line or separated by commas or spaces, and no list once cleared", async () => {
  fake.triggers.update.mockResolvedValue(triggerRow());
  const { user } = mount(hook("github"));
  const field = screen.getByLabelText<HTMLTextAreaElement>("Only these events");
  expect(field.placeholder).toBe("issues, pull_request");
  expect(screen.getByText(/GitHub's first delivery is ping.* Leave empty for every event\.$/)).toBeTruthy();
  await user.type(field, "issues, pull_request{Enter}ping issues");
  expect(fake.triggers.update).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ config: { kind: "webhook", events: ["issues", "pull_request", "ping"] } });
  cleanup();
  const again = mount(hook("stripe", ["invoice.paid", "charge.refunded"]));
  const listed = screen.getByLabelText<HTMLTextAreaElement>("Only these events");
  expect(listed.value).toBe("invoice.paid\ncharge.refunded");
  expect(listed.placeholder).toBe("invoice.payment_failed");
  await again.user.clear(listed);
  await again.user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[1]![0].config).toEqual({ kind: "webhook" });
});

test("TriggerSheet › a bad event name is told on blur and on Save, which keeps what was typed and goes back to the field", async () => {
  const { user } = mount(hook("github"));
  const field = screen.getByLabelText<HTMLTextAreaElement>("Only these events");
  await user.type(field, "issues <b>x</b>");
  expect(screen.queryByRole("alert")).toBeNull();
  await user.tab();
  const words = "“<b>x</b>” isn't an event name: use letters, digits and . _ : - only.";
  expect(screen.getByRole("alert").textContent).toBe(words);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(field.getAttribute("aria-describedby")!.split(" ")[0]!)!.textContent).toBe(words);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([words, words]);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("issues <b>x</b>");
  await user.clear(field);
  await user.type(field, "a".repeat(101));
  await user.tab();
  expect(screen.getByText(/is too long: 100 characters at most\.$/)).toBeTruthy();
  await user.clear(field);
  await user.click(field);
  await user.paste(Array.from({ length: 51 }, (_, i) => `e${i}`).join(" "));
  await user.tab();
  expect(screen.getByText("At most 50 events.")).toBeTruthy();
  expect(fake.triggers.update).not.toHaveBeenCalled();
});

test("TriggerSheet › without a check that names events, a list can only be cleared, with a warning; without a list, a line points to the check", () => {
  const warning = /^Without a GitHub, Stripe or Standard Webhooks check, Dispand can't read event names, so every delivery is filtered/;
  const pointer = "Check GitHub, Stripe or Standard Webhooks signatures to start Jobs only for some events.";
  for (const check of ["hmac", null] as const) {
    mount(hook(check));
    expect(screen.queryByLabelText("Only these events")).toBeNull();
    expect(screen.getByText(pointer)).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    cleanup();
    mount(hook(check, ["issues"]));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Only these events").value).toBe("issues");
    expect(screen.getByText(warning).closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByText(pointer)).toBeNull();
    cleanup();
  }
  mount(hook("github", ["issues"]));
  expect(screen.queryByText(warning)).toBeNull();
});

test("TriggerSheet › a webhook just created shows Only these events once its check is saved", async () => {
  fake.triggers.create.mockResolvedValue(hook(null));
  fake.triggers.replaceUrl.mockResolvedValue({ path: "/hooks/x" });
  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  fake.triggers.get.mockResolvedValue(hook(null));
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Issues");
  await user.click(screen.getByRole("radio", { name: "Webhook" }));
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  await screen.findByLabelText("Webhook URL");
  await user.click(screen.getByRole("radio", { name: "GitHub" }));
  await user.type(screen.getByLabelText("Signing secret"), "s3cret");
  // The choice alone shows nothing: the field follows the saved check.
  expect(screen.queryByLabelText("Only these events")).toBeNull();
  fake.triggers.get.mockResolvedValue(hook("github"));
  await user.type(screen.getByLabelText("Signing secret"), "{Enter}");
  expect(await screen.findByLabelText("Only these events")).toBeTruthy();
});

test("TriggerSheet › on hold, an event list that takes less says what waits may be dropped and sends the number shown; one that takes more doesn't", async () => {
  fake.triggers.update.mockRejectedValue(new Error("More arrived"));
  const { user } = mount({ ...hook("github", ["issues"]), heldAt: new Date(), waiting: 3 });
  const field = screen.getByLabelText("Only these events");
  const save = screen.getByRole("button", { name: "Save" });
  await user.type(field, " push");
  expect(screen.queryByText(/saving drops/)).toBeNull();
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).not.toHaveProperty("expected");
  await user.clear(field);
  await user.type(field, "push");
  expect(screen.getByText("3 deliveries wait: saving drops those whose event isn't on the new list, and they start no Job.")).toBeTruthy();
  await user.click(save);
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ config: { events: ["push"] }, expected: 3 });
});

test("TriggerSheet › Filtered lists each name with its count and last time, as text, and says when nothing was", () => {
  mount(hook("github"));
  expect(screen.queryByText("Filtered")).toBeNull();
  cleanup();
  mount(hook("github", ["issues"]));
  expect(screen.getByText("Nothing filtered yet.")).toBeTruthy();
  cleanup();
  const at = new Date(2026, 11, 24, 10, 30);
  const long = `x${"y".repeat(99)}`;
  mount(
    hook(
      "github",
      ["issues"],
      [
        { name: "push", count: 14, at },
        { name: long, count: 1, at },
        { name: null, count: 2, at },
      ],
    ),
  );
  const rows = within(screen.getByRole("list", { name: "Filtered" })).getAllByRole("listitem");
  expect(rows[0]!.textContent).toMatch(/^push, 14 times · last .*24.*10:30/);
  expect(rows[1]!.textContent).toContain(`${long}, 1 time · last `);
  expect(within(rows[1]!).getByTitle(long)).toBeTruthy();
  expect(rows[2]!.textContent).toMatch(/^\(no name\), 2 times/);
  expect(screen.queryByText("Nothing filtered yet.")).toBeNull();
});

test("TriggerSheet › an automatic trigger says whose its Jobs are, and that saving makes them yours; a button says nothing", async () => {
  const weekly = { kind: "schedule", enabled: true, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } } as const;
  mount(triggerRow({ ...weekly, owner: { name: "Ada", you: false } } as never));
  expect(screen.getByText("Its Jobs are Ada's: they receive their approval requests first. Saving your changes keeps it theirs.")).toBeTruthy();
  cleanup();
  mount(triggerRow({ ...weekly, owner: { name: "Me", you: true } } as never));
  expect(screen.getByText("Its Jobs are yours: you receive their approval requests first.")).toBeTruthy();
  cleanup();
  mount(triggerRow({ ...weekly, owner: null } as never));
  expect(screen.getByText("Its owner left. Once you save, its future Jobs are yours, and their approval requests come to you first.")).toBeTruthy();
  cleanup();
  const { user } = mount();
  expect(screen.queryByText(/approval requests/)).toBeNull();
  await user.click(screen.getByRole("radio", { name: "Schedule" }));
  expect(screen.getByText("Its Jobs will be yours: you receive their approval requests first.")).toBeTruthy();
});

const mine = [{ id: "enr_1", runnerId: "r1", harness: "codex" as const, mine: true, createdAt: new Date() }];
const daily = { kind: "schedule", enabled: true, config: { kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" } } as const;

test("TriggerSheet › on someone else's schedule, picking your subscription says it takes it over, and saving asks for that", async () => {
  fake.runners.subscriptions.mockResolvedValue(mine);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const changedBy = { name: "Bo", at: new Date("2026-12-20T10:00:00Z") };
  const { user } = mount(triggerRow({ ...daily, owner: { name: "Ada", you: false }, workspaceKey: false, changedBy } as never));
  expect(screen.getByText(/^Last changed by Bo, /)).toBeTruthy();
  const field = screen.getByRole("combobox", { name: "Runs on" });
  expect(field.textContent).toBe("Ada's subscription");
  await user.click(field);
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  expect(screen.getByText("Saving with your subscription makes it yours, not Ada's: its future Jobs and their approval requests come to you.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ takeOver: true });
  expect(fake.triggers.update.mock.calls[0]![0]).not.toHaveProperty("workspaceKey");
});

test("TriggerSheet › a trigger that waits for its person can't be turned on, unless it is taken over", async () => {
  fake.runners.subscriptions.mockResolvedValue([]);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const why = "Off until Bob accepts their invitation.";
  for (const [kind, name, on] of [
    [{ kind: "webhook", config: { kind: "webhook" } }, "Enabled", true],
    [daily, "Off", false],
  ] as const) {
    fake.triggers.update.mockClear();
    const { user } = mount(triggerRow({ ...kind, enabled: false, waitsFor: "Bob", owner: { name: "Bob", you: false }, workspaceKey: false } as never));
    const control = () => screen.getByRole<HTMLInputElement>("switch", { name });
    expect(control().disabled).toBe(true);
    expect(control().checked).toBe(!on);
    expect(document.getElementById(control().getAttribute("aria-describedby")!)!.textContent).toBe(why);
    await user.click(screen.getByRole("button", { name: "Make it mine" }));
    expect(screen.queryByText(why)).toBeNull();
    await user.click(control());
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ takeOver: true, enabled: true });
    cleanup();
  }
});

test("TriggerSheet › anyone puts a schedule on the workspace key; its owner's subscription isn't offered back to someone else", async () => {
  fake.runners.subscriptions.mockResolvedValue([]);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const { user } = mount(triggerRow({ ...daily, owner: { name: "Ada", you: false }, workspaceKey: false } as never));
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Ada's subscription", "Workspace model key"]);
  await user.click(screen.getByRole("option", { name: "Workspace model key" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ workspaceKey: true });
  cleanup();
  mount(triggerRow({ ...daily, owner: { name: "Ada", you: false }, workspaceKey: true } as never));
  await userEvent.setup().click(screen.getByRole("combobox", { name: "Runs on" }));
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Workspace model key"]);
});

test("TriggerSheet › its owner takes it off the key; Make it mine takes over any automatic trigger without touching the key", async () => {
  fake.runners.subscriptions.mockResolvedValue(mine);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const { user } = mount(triggerRow({ ...daily, owner: { name: "Me", you: true }, workspaceKey: true } as never));
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ workspaceKey: false });
  expect(fake.triggers.update.mock.calls[0]![0]).not.toHaveProperty("takeOver");
  cleanup();
  const webhook = { kind: "webhook" as const, config: { kind: "webhook" } as never, webhookUrlAt: null, lastDeliveries: [], webhookSignature: null };
  const again = mount(triggerRow({ ...webhook, owner: { name: "Ada", you: false } } as never));
  await again.user.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(screen.getByText(/Once you save, it is yours/)).toBeTruthy();
  await again.user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[1]![0]).toMatchObject({ takeOver: true });
  expect(fake.triggers.update.mock.calls[1]![0]).not.toHaveProperty("workspaceKey");
});

test("TriggerSheet › a table change, a poll and a webhook say what they run on, as a schedule does", async () => {
  fake.runners.subscriptions.mockResolvedValue(mine);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const webhook = { kind: "webhook" as const, config: { kind: "webhook" } as never, webhookUrlAt: null, lastDeliveries: [], webhookSignature: null };
  const { user } = mount(triggerRow({ ...webhook, owner: { name: "Me", you: true }, workspaceKey: true } as never));
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ workspaceKey: false });
});

test("TriggerSheet › Keep it theirs undoes picking your subscription, and Make it mine shows it on yours", async () => {
  fake.runners.subscriptions.mockResolvedValue(mine);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const { user } = mount(triggerRow({ ...daily, owner: { name: "Ada", you: false }, workspaceKey: false } as never));
  const field = screen.getByRole("combobox", { name: "Runs on" });
  await user.click(field);
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  await user.click(screen.getByRole("button", { name: "Keep it theirs" }));
  expect(field.textContent).toBe("Ada's subscription");
  await user.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(field.textContent).toBe("Your subscription");
  await user.click(screen.getByRole("button", { name: "Keep it theirs" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).not.toHaveProperty("takeOver");
});

test("TriggerSheet › without a subscription, Keep it theirs after Make it mine leaves it on its owner's", async () => {
  fake.triggers.update.mockResolvedValue(triggerRow());
  const webhook = { kind: "webhook" as const, config: { kind: "webhook" } as never, webhookUrlAt: null, lastDeliveries: [], webhookSignature: null };
  const { user } = mount(triggerRow({ ...webhook, owner: { name: "Ada", you: false }, workspaceKey: false } as never));
  const field = screen.getByRole("combobox", { name: "Runs on" });
  await user.click(screen.getByRole("button", { name: "Make it mine" }));
  expect(field.textContent).toBe("Workspace model key");
  await user.click(screen.getByRole("button", { name: "Keep it theirs" }));
  expect(field.textContent).toBe("Ada's subscription");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).not.toHaveProperty("workspaceKey");
});

test("replacing a webhook's URL asks from the keyboard too: the question gets the focus, and gives it back", async () => {
  mount(triggerRow({ id: "trigger_w", kind: "webhook", config: { kind: "webhook" }, webhookUrlAt: new Date("2026-12-01T10:00:00Z") }));
  await keyboardConfirm("Replace URL", "Keep it");
});

test("the arrow keys move through what starts a trigger and pick one", async () => {
  const { user } = mount();
  screen.getByRole("radio", { name: "Chat" }).focus();
  await user.keyboard("{ArrowRight>}");
  const next = screen.getByRole("radio", { name: "Button" });
  // Held until the focus has moved, as a key press is.
  await waitFor(() => expect(document.activeElement).toBe(next));
  expect(next.getAttribute("aria-checked")).toBe("true");
});

const heldHook = triggerRow({ id: "trigger_1", name: "Calls", kind: "webhook", config: { kind: "webhook" }, heldAt: new Date(), heldBy: "Ada", waiting: 3 });

test.each([
  {
    language: "en",
    save: "Save",
    off: "Enabled",
    title: "Turn off and drop 3 waiting?",
    text: "They start no Job and can't be brought back.",
    keep: "Keep on hold",
    confirm: (n: number) => `Turn off and drop ${n}`,
    remove: "Delete trigger",
    waiting: "3 waiting on its hold are dropped if you delete it or turn it off: they start no Job and can't be brought back.",
    instead: "Turn off instead",
  },
  {
    language: "fr",
    save: "Enregistrer",
    off: "Activé",
    title: "Désactiver et abandonner 3 en attente ?",
    text: "Aucun Job ne démarre pour eux, et ils ne peuvent pas être récupérés.",
    keep: "Garder suspendu",
    confirm: (n: number) => `Désactiver et abandonner (${n})`,
    remove: "Supprimer le déclencheur",
    waiting: "3 en attente sont abandonnés si vous le supprimez ou le désactivez : aucun Job ne démarre pour eux, et ils ne peuvent pas être récupérés.",
    instead: "Désactiver plutôt",
  },
])("TriggerSheet › turning off a trigger on hold says how many waiting go, and sends the number shown ($language)", async (c) => {
  const { I18nextProvider } = await import("react-i18next");
  const { createI18n } = await import("../../lib/i18n.ts");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const sheet = (waiting: number) => (
    <I18nextProvider i18n={createI18n(c.language as "en" | "fr")}>
      <QueryClientProvider client={client}>
        <TriggerSheet agentId="agent_1" trigger={{ ...heldHook, waiting } as never} onClose={onClose} />
      </QueryClientProvider>
    </I18nextProvider>
  );
  fake.triggers.forms.mockResolvedValue({ forms: 0, others: 0, built: 0 });
  const { rerender } = render(sheet(3));
  const user = userEvent.setup();
  const openDelete = async () => {
    cleanup();
    render(sheet(3));
    await user.click(screen.getByRole("button", { name: c.remove }));
    return screen.findByRole("dialog", { name: /Calls/ });
  };
  await user.click(screen.getByRole("switch", { name: c.off }));
  const save = screen.getByRole("button", { name: c.save });
  await user.click(save);
  let dialog = await screen.findByRole("dialog", { name: c.title });
  expect(dialog.textContent).toContain(c.text);
  await user.click(within(dialog).getByRole("button", { name: c.keep }));
  await waitFor(() => expect(document.activeElement).toBe(save));
  expect(fake.triggers.update).not.toHaveBeenCalled();
  // More arrived meanwhile: refused, and the list read again brings the new number.
  await user.click(save);
  dialog = await screen.findByRole("dialog", { name: c.title });
  fake.triggers.update.mockRejectedValueOnce(new Error("More arrived"));
  await user.click(within(dialog).getByRole("button", { name: c.confirm(3) }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("More arrived");
  rerender(sheet(5));
  fake.triggers.update.mockResolvedValue(heldHook);
  await user.click(within(dialog).getByRole("button", { name: c.confirm(5) }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(fake.triggers.update.mock.calls.map(([input]) => input)).toEqual([
    expect.objectContaining({ id: "trigger_1", enabled: false, expected: 3 }),
    expect.objectContaining({ id: "trigger_1", enabled: false, expected: 5 }),
  ]);
  // The delete confirmation's "Turn off instead" says it too.
  dialog = await openDelete();
  expect(within(dialog).getByText(c.waiting)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: c.instead }));
  expect(fake.triggers.update.mock.lastCall![0]).toEqual({ id: "trigger_1", enabled: false, expected: 3 });
  // So does the deletion.
  dialog = await openDelete();
  await user.click(within(dialog).getByRole("button", { name: c.remove }));
  expect(fake.triggers.delete.mock.lastCall![0]).toEqual({ id: "trigger_1", expected: 3 });
});

test("a refused trigger takes the focus to why", async () => {
  const words = "Only a manager can change this: it uses a table only managers can open.";
  fake.triggers.create.mockRejectedValue(Object.assign(new Error(words), { code: "FORBIDDEN" }));
  const { user } = mount();
  await user.type(screen.getByLabelText("Name"), "Ask the clerk");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(words);
  expect(document.activeElement).toBe(alert);
});

test("a poll skipped for an account its owner can't use says whom to ask, to who manages the trigger, the account unnamed unless they use it", async () => {
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry()] }));
  fake.tools.pollable.mockResolvedValue([pollAction({ name: "list_mail", readOnly: true, allowed: true, pollable: true })]);
  fake.tools.askFor.mockResolvedValue({
    account: null,
    people: [
      { userId: "u_pat", name: "Pat" },
      { userId: "u_ana", name: "Ana" },
    ],
  });
  const config = { kind: "poll", toolId: "tool_mail", action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 };
  const skipped = {
    at: new Date("2026-11-12T09:05:00Z"),
    status: "skipped",
    found: 0,
    fresh: 0,
    message: JSON.stringify({ key: "tools.call.closedAccount" }),
    items: [],
  };
  mount({ ...(triggerRow() as object), id: "trigger_1", kind: "poll", config, lastPolls: [skipped] });
  expect(await screen.findByText("Ask Pat and Ana for access to a restricted item it uses.")).toBeTruthy();
  expect(fake.tools.askFor.mock.calls[0]![0]).toEqual({ toolId: "tool_mail", item: { kind: "trigger", id: "trigger_1" } });
});
