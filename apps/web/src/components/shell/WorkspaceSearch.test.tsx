// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { createI18n, type Language } from "../../lib/i18n.ts";
import type { Outputs } from "../../test/fake-api.ts";
import type { Workspace } from "../../lib/workspace.tsx";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
const workspace: Workspace = { organizationId: "org", workspaceId: "ws", role: "member", permissions: permissionsAt("member"), name: "Support" };
vi.mock("../../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ current: workspace, workspaces: [workspace] }) }));
// The shell's own account entries (a hosted shell has some) are destinations too.
vi.mock("#web-shell", async (original) => ({
  default: { ...(await original<{ default: object }>()).default, searchEntries: () => [{ label: "Billing", href: "/billing" }] },
}));
const { WorkspaceSearch } = await import("./WorkspaceSearch.tsx");

const empty: Outputs["search"]["resources"] = {
  pages: [],
  agents: [],
  workflows: [],
  memories: [],
  plugins: [],
  tools: [],
  skills: [],
  harnesses: [],
  runners: [],
  people: [],
  tables: [],
  fields: [],
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open(language: Language = "en") {
  fake.runs.conversations.mockResolvedValue([]);
  fake.search.resources.mockResolvedValue(empty);
  fake.help.pages.mockResolvedValue([]);
  const onOpenChange = vi.fn();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WorkspaceSearch open person={{ name: "Lee", email: "lee@example.test" }} onOpenChange={onOpenChange} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { user: userEvent.setup(), box: screen.getByRole("combobox"), onOpenChange };
}

test("filters live, respects visibility, and opens a workspace page from the keyboard", async () => {
  const { user, box, onOpenChange } = open();
  expect(fake.search.resources).not.toHaveBeenCalled();
  await user.type(box, "Audit");
  expect(await screen.findByText("No matches for “Audit”.")).toBeTruthy();
  await user.clear(box);
  await user.type(box, "Spending");
  expect(screen.getByRole("group", { name: "Go to" })).toBeTruthy();
  await user.keyboard("{Enter}");
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/spending" });
});

test("a field-only match opens its table at that exact field", async () => {
  const { user, box } = open();
  fake.search.resources.mockResolvedValue({ ...empty, fields: [{ id: "f", name: "Postal code", tableId: "t", tableName: "Addresses" }] });
  await user.type(box, "Postal");
  const fields = await screen.findByRole("group", { name: "Data structures" });
  await user.click(within(fields).getByRole("option", { name: "Postal code Addresses" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/data/$tableId", params: { tableId: "t" }, search: { field: "f" } });
});

test("pages of the user guide that hold the words are a Help group, opening on the Help page", async () => {
  const { user, box } = open();
  fake.help.pages.mockResolvedValue([{ path: "agents/harnesses", group: "Agents and chats", title: "Harnesses", description: "Where agents run." }]);
  await user.type(box, "harness");
  const help = await screen.findByRole("group", { name: "Help" });
  expect(fake.help.pages).toHaveBeenCalledWith({ query: "harness" }, expect.anything());
  await user.click(within(help).getByRole("option", { name: "Harnesses Agents and chats" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/help", search: { page: "agents/harnesses" } });
});

test("an entry of an agent's memory opens on its page, one of the person's private memory with it on theirs", async () => {
  const { user, box } = open();
  const found = { name: "Delivery times", tableId: null, agentId: "agt" };
  fake.search.resources.mockResolvedValue({
    ...empty,
    memories: [
      { ...found, id: "shared", scope: "agent" },
      { ...found, id: "mine", name: "My suppliers", scope: "person" },
    ],
  });
  await user.type(box, "supp");
  await user.click(await screen.findByRole("option", { name: "My suppliers" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/memory", search: { memory: "mine" } });
  await user.click(screen.getByRole("option", { name: "Delivery times" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/agents/$id", params: { id: "agt" }, search: { tab: "memory", memory: "shared" } });
});

test("clears previous remote results while the next query is loading", async () => {
  const { user, box } = open();
  fake.search.resources.mockResolvedValueOnce({ ...empty, pages: [{ id: "p", name: "Support overview" }] }).mockImplementation(() => new Promise(() => {}));
  await user.type(box, "Support");
  expect(await screen.findByRole("option", { name: "Support overview" })).toBeTruthy();
  await user.type(box, "x");
  expect(screen.queryByRole("option", { name: "Support overview" })).toBeNull();
  expect(screen.getByText("Searching…")).toBeTruthy();
  await user.keyboard("{Enter}");
  expect(navigate).not.toHaveBeenCalled();
});

test("keeps French aliases and matching resource and conversation groups in menu order", async () => {
  const { user, box } = open("fr");
  fake.search.resources.mockResolvedValue({
    ...empty,
    pages: [{ id: "p", name: "Outils marketing" }],
    agents: [{ id: "a", name: "Outils QA" }],
  });
  const run = {
    id: "r",
    title: "Outils QA",
    agentName: "Alex",
    agentId: "a",
    triggerId: "tr",
    canContinue: false,
    client: null,
    shared: true,
    startedBy: null,
    state: "working" as const,
    activityAt: new Date(),
  };
  fake.runs.conversations.mockResolvedValue([
    { ...run, scope: "personal" },
    { ...run, id: "s", scope: "workspace", startedBy: "Bea" },
  ]);
  await user.type(box, "Outils");
  await screen.findByRole("group", { name: "Agents" });
  expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual([
    "Pages",
    "Agents",
    "Aller à",
    "Vos conversations",
    "Conversations partagées par d’autres",
  ]);
  const [own] = within(screen.getByRole("group", { name: "Vos conversations" })).getAllByRole("option");
  expect(own!.textContent).toContain("Alex · Partagée · ");
  const [peers] = within(screen.getByRole("group", { name: "Conversations partagées par d’autres" })).getAllByRole("option");
  expect(peers!.textContent).toContain("Alex · Bea · ");
  expect(peers!.textContent).not.toContain("Partagée");
  await user.click(screen.getByRole("option", { name: "Outils Plugins" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/tools" });
});

test("retries a failed provider while keeping navigation results", async () => {
  const { user, box } = open();
  fake.search.resources.mockRejectedValueOnce(new Error("network")).mockResolvedValue({ ...empty, tools: [{ id: "t", name: "Skills QA" }] });
  await user.type(box, "Skills");
  expect(screen.getByRole("option", { name: "Skills Plugins" })).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("option", { name: "Skills QA" })).toBeTruthy();
});

test("Escape returns focus to the opener and keeps the mobile drawer open", async () => {
  const selected = vi.fn();
  function Launcher() {
    const [opened, setOpened] = useState(false);
    return (
      <>
        <button onClick={() => setOpened(true)}>Open search</button>
        <WorkspaceSearch open={opened} onOpenChange={setOpened} person={{ name: "Lee", email: "lee@example.test" }} onSelectResult={selected} />
      </>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Launcher />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const opener = screen.getByRole("button", { name: "Open search" });
  await user.click(opener);
  expect(document.activeElement).toBe(screen.getByRole("combobox"));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(selected).not.toHaveBeenCalled();
});

test("arrow-key selection stays on the same option when an earlier group arrives", async () => {
  const { user, box } = open();
  let resolve!: (value: typeof empty) => void;
  fake.search.resources.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await user.type(box, "s");
  await waitFor(() => expect(fake.search.resources).toHaveBeenCalled());
  await user.keyboard("{ArrowDown}");
  const selected = screen.getByRole("option", { selected: true }).textContent;
  await act(async () => resolve({ ...empty, pages: [{ id: "p", name: "Sales" }] }));
  await screen.findByRole("option", { name: "Sales" });
  expect(screen.getByRole("option", { selected: true }).textContent).toBe(selected);
});

test("an uncached offline search waits for the connection before saying there are no matches", async () => {
  onlineManager.setOnline(false);
  try {
    const { user, box } = open();
    await user.type(box, "unlisted");
    await screen.findByText("Search will resume when you’re back online.");
    expect(screen.queryByText(/No matches/)).toBeNull();
    onlineManager.setOnline(true);
    await screen.findByText("No matches for “unlisted”.");
  } finally {
    onlineManager.setOnline(true);
  }
});

test("every static result opens the page its label names, a tab or a part showing the destination it is in", async () => {
  const { user, box } = open();
  const go = async (query: string, name: string, to: string) => {
    await user.clear(box);
    await user.type(box, query);
    await user.click(await screen.findByRole("option", { name }));
    expect(navigate).toHaveBeenLastCalledWith({ to });
  };
  await go("Inbox", "Inbox", "/inbox");
  await go("Pages", "Pages", "/settings/pages");
  await go("Runs", "Runs Workflows", "/settings/workflows/runs");
  await go("Installed", "Installed Plugins", "/settings/plugins/installed");
  await go("Agent triggers", "Agent triggers Agents", "/settings/agents");
  await go("Workflow starts", "Workflow starts Workflows", "/settings/workflows");
  expect(screen.queryByRole("group", { name: "Pages" })).toBeNull();
});

test("a workflow is found by name and opens its editor", async () => {
  const { user, box } = open();
  fake.search.resources.mockResolvedValue({ ...empty, workflows: [{ id: "wf", name: "Refund approvals" }] });
  await user.type(box, "refund");
  const group = await screen.findByRole("group", { name: "Workflows" });
  await user.click(within(group).getByRole("option", { name: "Refund approvals" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/$id", params: { id: "wf" } });
});

test("an entry of the shell opens its address", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  try {
    const { user, box } = open();
    await user.type(box, "Billing");
    await user.click(await screen.findByRole("option", { name: "Billing" }));
    expect(assign).toHaveBeenCalledWith("/billing");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("people are found by a member a team gives Invite and remove people, and by nobody without it", async () => {
  const { user, box } = open();
  fake.search.resources.mockResolvedValue({ ...empty, people: [{ id: "pat", name: "Pat Lee" }] });
  await user.type(box, "Pat");
  expect(await screen.findByText("No matches for “Pat”.")).toBeTruthy();
  cleanup();
  workspace.permissions = ["people"];
  try {
    const again = open();
    fake.search.resources.mockResolvedValue({ ...empty, people: [{ id: "pat", name: "Pat Lee" }] });
    await again.user.type(again.box, "Pat");
    const people = await screen.findByRole("group", { name: "People" });
    await again.user.click(within(people).getByRole("option", { name: /Pat Lee/ }));
    expect(navigate).toHaveBeenCalledWith({ to: "/settings/people", search: { person: "pat" } });
  } finally {
    workspace.permissions = permissionsAt("member");
  }
});
