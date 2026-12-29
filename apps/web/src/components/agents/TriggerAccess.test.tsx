// @vitest-environment jsdom
import { say } from "@dispand/domain/messages/index.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentDetail, toolEntry, toolRow, triggerRow } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
vi.mock("@tanstack/react-router", async (original) => ({ ...(await original<typeof import("@tanstack/react-router")>()), useNavigate: () => vi.fn() }));
const { TriggerSheet } = await import("./TriggerSheet.tsx");
const { TriggerList } = await import("./TriggerList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

beforeEach(() => {
  fake.spending.trigger.mockResolvedValue({ budget: null, jobLimit: { cents: null, agentCents: null, workspaceCents: 500 }, others: [] } as never);
  fake.spending.workspace.mockResolvedValue({ timeZone: "UTC", timeZoneSet: false } as never);
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [toolEntry({ toolId: "tool_gmail", name: "Gmail" })] }));
});

/** The reader's own account on a tool. */
const signedIn = (id: string, status: "connected" | "reauthorize" = "connected") => ({ mine: { id, status, error: null } });
const gmail = (signInMode: "private" | "shared") =>
  toolRow({ id: "tool_gmail", name: "Gmail (private)", serverName: "Gmail", signInMode, ...(signInMode === "private" ? signedIn("signin_gmail") : {}) });
const GMAIL = { tool: "tool_gmail", signIn: "signin_gmail" };
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const mount = (trigger?: unknown) => {
  render(
    <QueryClientProvider client={client()}>
      <TriggerSheet agentId="agent_1" trigger={trigger as never} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
};
const scheduled = (given: Record<string, unknown> = {}) =>
  triggerRow({ kind: "schedule", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }, ...given } as never);

test("a trigger of an agent that may use a private account is Private by default, with its line, and Workspace says who reads what", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  fake.triggers.create.mockResolvedValue(scheduled());
  const user = mount();
  await user.click(screen.getByRole("radio", { name: "Button" }));
  const group = await screen.findByRole("group", { name: "Who has access" });
  const priv = within(group).getByRole<HTMLInputElement>("radio", { name: "Private" });
  expect(priv.checked).toBe(true);
  expect(within(group).getByText("Only you see this trigger and its Jobs, which may use your Gmail account.")).toBeTruthy();
  await user.click(within(group).getByRole("radio", { name: "Workspace" }));
  expect(within(group).getByText("Everyone in the workspace will read what its Jobs bring back from your Gmail account.")).toBeTruthy();
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(fake.triggers.create.mock.calls[0]![0]).toMatchObject({ access: "workspace", accounts: [GMAIL] });
});

test("nothing is asked, and nothing sent, of a trigger that uses no private account", async () => {
  fake.tools.list.mockResolvedValue([gmail("shared")]);
  fake.triggers.create.mockResolvedValue(scheduled());
  const user = mount();
  await user.click(screen.getByRole("radio", { name: "Button" }));
  await user.type(screen.getByLabelText("Name"), "Morning mail");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  expect(screen.queryByRole("group", { name: "Who has access" })).toBeNull();
  expect(fake.triggers.create.mock.calls[0]![0]).not.toHaveProperty("access");
});

test("a chat uses the account of whoever writes there: no access to choose", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  mount();
  await screen.findByLabelText("Name");
  expect(screen.queryByRole("group", { name: "Who has access" })).toBeNull();
});

test("someone else's private account: both options are disabled, and say why", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  mount(scheduled({ access: "workspace", owner: { name: "Ana", you: false } }));
  const group = await screen.findByRole("group", { name: "Who has access" });
  const workspaceOption = within(group).getByRole<HTMLInputElement>("radio", { name: "Workspace" });
  expect(workspaceOption.disabled).toBe(true);
  expect(workspaceOption.checked).toBe(true);
  expect(within(group).getByRole<HTMLInputElement>("radio", { name: "Private" }).disabled).toBe(true);
  const why = "Only Ana can make this trigger visible to the workspace, because it uses their private account.";
  expect(within(group).getByText(why)).toBeTruthy();
  expect(workspaceOption.getAttribute("aria-describedby")).toBe(within(group).getByText(why).id);
});

test("the owner of a trigger open to the workspace reads that people there can change what it reads", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  mount(scheduled({ access: "workspace", owner: { name: "Ana", you: true }, information: say("triggers.sharedUse") } as never));
  expect(await screen.findByText("People in the workspace can change what it reads with your account.")).toBeTruthy();
});

test("the owner of a private button may open it to the workspace", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  fake.triggers.update.mockResolvedValue(triggerRow());
  const user = mount(triggerRow({ access: "private", instructions: "Work.", owner: { name: "Ana", you: true } } as never));
  const group = await screen.findByRole("group", { name: "Who has access" });
  await user.click(within(group).getByRole("radio", { name: "Workspace" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ access: "workspace", accounts: [GMAIL] });
});

test.each(["button", "chat"])(
  "a private %s that uses no private account, left so as its agent was opened, may be opened by its owner; not while the agent is private",
  async (placement) => {
    fake.tools.list.mockResolvedValue([gmail("shared")]);
    fake.triggers.update.mockResolvedValue(triggerRow());
    const mine = triggerRow({ access: "private", config: { kind: "manual", placement }, instructions: "Work.", owner: { name: "Ana", you: true } } as never);
    const user = mount(mine);
    const group = await screen.findByRole("group", { name: "Who has access" });
    expect(within(group).getByText("Only you see this trigger and its Jobs.")).toBeTruthy();
    await user.click(within(group).getByRole("radio", { name: "Workspace" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ access: "workspace", accounts: [] });
    cleanup();
    fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", access: "private", tools: [] }));
    mount(mine);
    await waitFor(() => expect(fake.agents.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("group", { name: "Who has access" })).toBeNull();
  },
);

const pollOf = (given: Record<string, unknown>) =>
  triggerRow({
    ...{ kind: "poll", config: { kind: "poll", toolId: "tool_gmail", action: "list", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 } },
    ...given,
  } as never);

test("opening a private trigger to the workspace says first that all it collected goes, with the items that wait, by their count, and its poll history", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  fake.tools.pollable.mockResolvedValue([{ name: "list", pollable: true }] as never);
  const mine = { access: "private", owner: { name: "Ana", you: true } };
  const user = mount(pollOf({ ...mine, drops: { waiting: 2, polls: true } }));
  const group = await screen.findByRole("group", { name: "Who has access" });
  const all = () => screen.queryByText("Everything it collected while private is deleted, including what arrives until this change is applied.");
  expect([all(), screen.queryByText(/will be/)]).toEqual([null, null]);
  await user.click(within(group).getByRole("radio", { name: "Workspace" }));
  expect(all()).toBeTruthy();
  expect(screen.getByText("2 waiting items will be dropped.")).toBeTruthy();
  expect(screen.getByText("Its poll history will be cleared.")).toBeTruthy();
  await user.click(within(group).getByRole("radio", { name: "Private" }));
  expect([all(), screen.queryByText(/will be/)]).toEqual([null, null]);
  cleanup();

  // One that waits; no poll; nothing at all.
  for (const [drops, said] of [
    [{ waiting: 1, polls: false }, ["1 waiting item will be dropped."]],
    [{ waiting: 0, polls: true }, ["Its poll history will be cleared."]],
    [undefined, []],
  ] as const) {
    const again = mount(pollOf({ ...mine, ...(drops ? { drops } : {}) }));
    await again.click(within(await screen.findByRole("group", { name: "Who has access" })).getByRole("radio", { name: "Workspace" }));
    expect(all()).toBeTruthy();
    expect(screen.queryAllByText(/will be (dropped|cleared)/).map((p) => p.textContent)).toEqual(said);
    cleanup();
  }
});

test("opening a private trigger to the workspace says first how many table changes that wait will start its Jobs", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  for (const [changes, said] of [
    [1, "1 waiting table change will start a Job of the workspace."],
    [2, "2 waiting table changes will start Jobs of the workspace."],
  ] as const) {
    const config = { kind: "primitive", tableId: "table_1", operations: ["created"] };
    const drops = { waiting: 0, polls: false, changes };
    const user = mount(triggerRow({ kind: "primitive", config, access: "private", owner: { name: "Ana", you: true }, drops } as never));
    const group = await screen.findByRole("group", { name: "Who has access" });
    expect(screen.queryByText(/waiting table change/)).toBeNull();
    await user.click(within(group).getByRole("radio", { name: "Workspace" }));
    expect(screen.getByText(said)).toBeTruthy();
    expect(screen.queryByText(/will be (dropped|cleared)|Everything it collected|The Audit keeps/)).toBeNull();
    cleanup();
  }
});

test("opening a private poll or webhook to the workspace says that the Audit keeps counts and sizes, whatever goes; opening a button, or taking a poll over, doesn't", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  fake.tools.pollable.mockResolvedValue([{ name: "list", pollable: true }] as never);
  const keeps = () => screen.queryByText("The Audit keeps how many items it received and their size, never their content.");
  const mine = { access: "private", instructions: "Work.", owner: { name: "Ana", you: true } };
  for (const [trigger, said] of [
    [pollOf({ ...mine, drops: { waiting: 2, polls: true } }), true],
    [pollOf(mine), true],
    [triggerRow({ ...mine, kind: "webhook", config: { kind: "webhook" }, lastDeliveries: [] } as never), true],
    [triggerRow(mine as never), false],
  ] as const) {
    const user = mount(trigger);
    const group = await screen.findByRole("group", { name: "Who has access" });
    expect(keeps()).toBeNull();
    await user.click(within(group).getByRole("radio", { name: "Workspace" }));
    expect(!!keeps()).toBe(said);
    cleanup();
  }
  const user = mount(pollOf({ access: "workspace", owner: { name: "Ana", you: false }, drops: { waiting: 1, polls: false } }));
  await user.click(await screen.findByRole("button", { name: "Make it mine" }));
  expect(screen.getByText("1 waiting item will be dropped.")).toBeTruthy();
  expect(keeps()).toBeNull();
});

test("taking over a poll of a private account says first how many waiting items go, and keeping it theirs takes that back", async () => {
  fake.runners.subscriptions.mockResolvedValue([{ id: "enr_1", runnerId: "r1", harness: "codex", mine: true, createdAt: new Date() }] as never);
  fake.tools.list.mockResolvedValue([gmail("private")]);
  fake.tools.pollable.mockResolvedValue([{ name: "list", pollable: true }] as never);
  const user = mount(pollOf({ access: "workspace", owner: { name: "Ana", you: false }, drops: { waiting: 1, polls: false } }));
  const take = await screen.findByRole("button", { name: "Make it mine" });
  expect(screen.queryByText(/will be dropped/)).toBeNull();
  await user.click(take);
  expect(screen.getByText("1 waiting item will be dropped.")).toBeTruthy();
  expect(screen.queryByText(/Everything it collected/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Keep it theirs" }));
  expect(screen.queryByText(/will be dropped/)).toBeNull();
  // Picking your subscription takes it over too, and says so.
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: "Your subscription" }));
  expect(screen.getByText("1 waiting item will be dropped.")).toBeTruthy();
  cleanup();
  // Its owner left: any save makes it the saver's.
  mount(pollOf({ access: "workspace", owner: null, drops: { waiting: 1, polls: false } }));
  expect(await screen.findByText("1 waiting item will be dropped.")).toBeTruthy();
});

test("a workspace poll its owner points at their private account shows Private, and saves what it shows", async () => {
  const [mail, wiki] = [gmail("private"), toolRow({ id: "tool_wiki", name: "Wiki" })];
  fake.tools.list.mockResolvedValue([mail, wiki]);
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: [mail, wiki].map((t) => toolEntry({ toolId: t.id, name: t.name })) }));
  const names = { arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
  const poll = (toolId: string) =>
    triggerRow({ kind: "poll", access: "workspace", config: { kind: "poll", toolId, action: "list", ...names }, owner: { name: "Ana", you: true } } as never);
  fake.tools.pollable.mockResolvedValue([{ name: "list", pollable: true }] as never);
  fake.triggers.update.mockResolvedValue(poll("tool_gmail"));
  const user = mount(poll("tool_wiki"));
  const radio = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });
  await screen.findByRole("group", { name: "Who has access" });
  expect(radio("Workspace").checked).toBe(true);
  await user.selectOptions(screen.getByLabelText("Tool"), "tool_gmail");
  await waitFor(() => expect(radio("Private").checked).toBe(true));
  await screen.findByRole("option", { name: "list" });
  await user.selectOptions(screen.getByLabelText("Action"), "list");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.calls[0]![0]).toMatchObject({ access: "private", config: { toolId: "tool_gmail" } });
  // Private too, it is for the account the form names.
  expect(fake.triggers.update.mock.calls[0]![0].accounts).toEqual([GMAIL]);
});

test("the owner of a trigger that runs without their account reads so and allows it there, which saves nothing else", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  const open = { access: "workspace" as const, owner: { name: "Ana", you: true } };
  fake.triggers.allowAccount.mockResolvedValue(scheduled({ ...open, information: say("triggers.sharedUse") }));
  const user = mount(scheduled({ ...open, withoutAccount: ["tool_gmail"] }));
  expect(await screen.findByText("This trigger runs without your Gmail account until you allow it.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Allow it to use my Gmail account" }));
  expect(fake.triggers.allowAccount.mock.calls[0]![0]).toEqual({ id: "trigger_1", accounts: [GMAIL] });
  const now = await screen.findByText("People in the workspace can change what it reads with your account.");
  expect(screen.queryByRole("button", { name: "Allow it to use my Gmail account" })).toBeNull();
  expect(document.activeElement!.contains(now)).toBe(true);
  expect(fake.triggers.update).not.toHaveBeenCalled();
});

test("a trigger whose agent was given another private tool since names that account alone as the one it runs without", async () => {
  const diary = toolRow({ id: "tool_diary", name: "Diary (private)", serverName: "Diary", signInMode: "private", ...signedIn("signin_diary") });
  fake.tools.list.mockResolvedValue([gmail("private"), diary]);
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: ["tool_gmail", "tool_diary"].map((toolId) => toolEntry({ toolId, name: toolId })) }));
  const open = { access: "workspace" as const, owner: { name: "Ana", you: true } };
  fake.triggers.allowAccount.mockResolvedValue(scheduled(open));
  const user = mount(scheduled({ ...open, withoutAccount: ["tool_diary"] }));
  expect(await screen.findByText("This trigger runs without your Diary account until you allow it.")).toBeTruthy();
  // Allowed, it is for every account the button names, and no other.
  await user.click(screen.getByRole("button", { name: "Allow it to use my Gmail and Diary account" }));
  expect(fake.triggers.allowAccount.mock.calls[0]![0]).toEqual({ id: "trigger_1", accounts: [GMAIL, { tool: "tool_diary", signIn: "signin_diary" }] });
  await waitFor(() => expect(screen.queryByText(/runs without your/)).toBeNull());
});

test("the owner of a trigger that runs without an account they haven't connected reads how to connect it; no save sends it, and it is asked for only once it is", async () => {
  const open = { access: "workspace" as const, owner: { name: "Ana", you: true }, withoutAccount: ["tool_gmail"] };
  const none = toolRow({ id: "tool_gmail", name: "Gmail (private)", serverName: "Gmail", signInMode: "private", mine: null });
  for (const tool of [none, { ...none, ...signedIn("signin_gmail", "reauthorize") }]) {
    fake.tools.list.mockResolvedValue([tool]);
    fake.triggers.update.mockResolvedValue(scheduled(open));
    const user = mount(scheduled(open));
    const group = await screen.findByRole("group", { name: "Who has access" });
    expect(within(group).getByText("Everyone in the workspace sees this trigger and its Jobs.")).toBeTruthy();
    expect(screen.getAllByText(/your Gmail account/).map((p) => p.textContent)).toEqual([
      "This trigger runs without your Gmail account: connect it in Tools, then allow it here.",
    ]);
    expect(screen.queryByRole("button", { name: /^Allow it to use/ })).toBeNull();
    await user.click(within(group).getByRole("radio", { name: "Private" }));
    expect(within(group).getByText("Only you see this trigger and its Jobs.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ access: "private", accounts: [] });
    cleanup();
  }
});

const DROPS = "Saving drops your Gmail account, whose sign-in stopped working. Sign in again, then allow it here.";
const broken = () => ({ ...gmail("private"), ...signedIn("signin_gmail", "reauthorize") });
const drops = () => screen.queryByText(DROPS);

test("an account the trigger is allowed, whose sign-in stopped working, is said to be dropped once who has access would be saved, and not by another save", async () => {
  fake.tools.list.mockResolvedValue([broken()]);
  fake.triggers.update.mockResolvedValue(scheduled());
  const mine = { access: "private" as const, owner: { name: "Ana", you: true } };
  const user = mount(scheduled(mine));
  const group = await screen.findByRole("group", { name: "Who has access" });
  expect(drops()).toBeNull();
  await user.click(within(group).getByRole("radio", { name: "Workspace" }));
  expect(drops()).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.triggers.update.mock.lastCall![0]).toMatchObject({ access: "workspace", accounts: [] });
  cleanup();

  // A chat made a button, or a new trigger, had none to drop.
  const chat = mount(triggerRow({ ...mine, config: { kind: "manual", placement: "chat" }, instructions: "Work." } as never));
  await chat.click(await screen.findByRole("radio", { name: "Button" }));
  await screen.findByRole("group", { name: "Who has access" });
  expect(drops()).toBeNull();
  cleanup();
  const made = mount();
  await made.click(screen.getByRole("radio", { name: "Button" }));
  await screen.findByRole("group", { name: "Who has access" });
  expect(drops()).toBeNull();
});

test("Allow of another account says first that it drops the one whose sign-in stopped working; allowed, the form asks to connect that one", async () => {
  const diary = toolRow({ id: "tool_diary", name: "Diary (private)", serverName: "Diary", signInMode: "private", ...signedIn("signin_diary") });
  fake.tools.list.mockResolvedValue([broken(), diary]);
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", tools: ["tool_gmail", "tool_diary"].map((toolId) => toolEntry({ toolId, name: toolId })) }));
  const open = { access: "workspace" as const, owner: { name: "Ana", you: true } };
  fake.triggers.allowAccount.mockResolvedValue(scheduled({ ...open, withoutAccount: ["tool_gmail"] }));
  const user = mount(scheduled({ ...open, withoutAccount: ["tool_diary"] }));
  const allow = await screen.findByRole("button", { name: "Allow it to use my Diary account" });
  expect(drops()).toBeTruthy();
  await user.click(allow);
  expect(await screen.findByText("This trigger runs without your Gmail account: connect it in Tools, then allow it here.")).toBeTruthy();
  expect([drops(), screen.queryByRole("button", { name: /^Allow it to use/ })]).toEqual([null, null]);
});

test("once allowed, the form follows the trigger as it is read again: an account changed in another tab is asked for", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  const open = { access: "workspace" as const, owner: { name: "Ana", you: true } };
  fake.triggers.allowAccount.mockResolvedValue(scheduled(open));
  const queries = client();
  const sheet = (withoutAccount?: string[]) => (
    <QueryClientProvider client={queries}>
      <TriggerSheet agentId="agent_1" trigger={scheduled({ ...open, ...(withoutAccount ? { withoutAccount } : {}) }) as never} onClose={() => {}} />
    </QueryClientProvider>
  );
  const { rerender } = render(sheet(["tool_gmail"]));
  const button = () => screen.queryByRole("button", { name: "Allow it to use my Gmail account" });
  await userEvent.setup().click(await screen.findByRole("button", { name: "Allow it to use my Gmail account" }));
  await waitFor(() => expect(button()).toBeNull());
  rerender(sheet());
  expect(button()).toBeNull();
  rerender(sheet(["tool_gmail"]));
  expect(button()).toBeTruthy();
});

test("someone else reads nothing of the owner's account, whether their own is connected, missing or broken", async () => {
  for (const tool of [gmail("private"), { ...gmail("private"), mine: null }, broken()]) {
    fake.tools.list.mockResolvedValue([tool as never]);
    mount(scheduled({ access: "workspace", owner: { name: "Ana", you: false } }));
    await screen.findByRole("group", { name: "Who has access" });
    expect(screen.queryByText(/runs without your|Saving drops/)).toBeNull();
    cleanup();
  }
});

test("a trigger open to the workspace that its owner allowed, or somebody else's, offers no way to allow it", async () => {
  fake.tools.list.mockResolvedValue([gmail("private")]);
  mount(scheduled({ access: "workspace", owner: { name: "Ana", you: false } }));
  await screen.findByRole("group", { name: "Who has access" });
  expect(screen.queryByText(/runs without your/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow it to use my Gmail account" })).toBeNull();
});

test("a manager reads the agent's private triggers as a row with the owner's name and cost, and deletes one once asked", async () => {
  fake.triggers.list.mockResolvedValue([]);
  fake.triggers.closed.mockResolvedValue([
    { id: "trigger_9", agentId: "agent_1", owner: { name: "Ana", you: false } },
    { id: "trigger_8", agentId: "agent_2", owner: { name: "Bo", you: false } },
  ] as never);
  fake.spending.month.mockResolvedValue({
    byAgent: [
      {
        agentId: "agent_1",
        triggers: [{ triggerId: "trigger_9", name: "Private", deleted: false, spend: { estimatedMicros: 1_500_000, subscriptionMicros: 0 } }],
      },
    ],
  } as never);
  render(
    <QueryClientProvider client={client()}>
      <TriggerList agentId="agent_1" />
    </QueryClientProvider>,
  );
  const row = (await screen.findByText("Private, Ana's")).closest("li")!;
  await waitFor(() => expect(row.textContent).toBe("Private, Ana's$1.50Delete"));
  expect(screen.queryByText(/Bo/)).toBeNull();

  const user = userEvent.setup();
  fake.triggers.forms.mockResolvedValue({ forms: 1, others: 1, built: 0 });
  const press = within(row).getByRole("button", { name: "Delete Ana's private trigger" });
  await user.click(press);
  const dialog = within(screen.getByRole("dialog", { name: "Delete Ana's private trigger?" }));
  expect(await dialog.findByText(/1 form on a page starts it/)).toBeTruthy();
  // It is theirs to turn off, not a manager's.
  expect(dialog.queryByRole("button", { name: "Turn off instead" })).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(press));
  expect(fake.triggers.delete).not.toHaveBeenCalled();
  await user.click(press);
  fake.triggers.closed.mockResolvedValue([]);
  const confirm = within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", { name: "Delete trigger" });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  await user.click(confirm);
  expect(fake.triggers.delete.mock.calls[0]![0]).toEqual({ id: "trigger_9" });
  await waitFor(() => expect(screen.queryByText("Private, Ana's")).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a member is never offered the managers' rows", async () => {
  workspace.role = "member";
  fake.triggers.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={client()}>
      <TriggerList agentId="agent_1" />
    </QueryClientProvider>,
  );
  await screen.findByText("No trigger yet");
  expect(fake.triggers.closed).not.toHaveBeenCalled();
});
