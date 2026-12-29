// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { TeamsSection } = await import("./TeamsSection.tsx");
const { workspace } = fake;
const scope = { organizationId: "org", workspaceId: "w" };
const ana = { userId: "ana", name: "Ana Diaz", email: "ana@example.com", twoFactor: false, teams: [], role: "member" as const };
const ben = { ...ana, userId: "ben", name: "Ben Okafor", email: "ben@example.com" };
const cleo = { ...ana, userId: "cleo", name: "Cleo Ng", email: "cleo@example.com" };
const dan = { ...ana, userId: "dan", name: "Dan Roe", email: "dan@example.com" };
const eve = { ...ana, userId: "eve", name: "Eve Li", email: "eve@example.com" };
const finance = {
  id: "t1",
  name: "Finance",
  description: "Pays the bills",
  permissions: [],
  people: [ana, ben, cleo, dan, eve].map(({ userId, name }) => ({ userId, name })),
};
const support = { id: "t2", name: "Support", description: "", permissions: [], people: [] };

function open(manager = true) {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TeamsSection scope={scope} manager={manager} />
    </QueryClientProvider>,
  );
}
const everyone = [ana, ben, cleo, dan, eve];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("with no team, a manager is told so and can create one", async () => {
  workspace.teams.mockResolvedValue([]);
  open();
  expect(await screen.findByRole("heading", { level: 2, name: "Teams" })).toBeTruthy();
  expect(screen.getByText(/A team gives no rights by itself/)).toBeTruthy();
  expect(await screen.findByText("No teams yet.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "New team" })).toBeTruthy();
});

test("a table lists each team with its people, by name, and an actions menu", async () => {
  workspace.teams.mockResolvedValue([finance, support]);
  open();
  const table = await screen.findByRole("table");
  const rows = within(table).getAllByRole("row");
  expect(within(rows[1]!).getByText("Finance")).toBeTruthy();
  expect(within(rows[1]!).getByText("Ana Diaz, Ben Okafor and 3 more")).toBeTruthy();
  expect(within(rows[2]!).getByText("Nobody yet")).toBeTruthy();
  expect(within(table).getByRole("columnheader", { name: "Actions" })).toBeTruthy();
  expect(within(table).getByRole("button", { name: "Actions for Finance" })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Filter teams" })).toBeNull();
});

test("more than 50 teams get a filter", async () => {
  workspace.teams.mockResolvedValue(Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, name: `Team ${i}`, description: "", permissions: [], people: [] })));
  const user = userEvent.setup();
  open();
  await user.type(await screen.findByRole("textbox", { name: "Filter teams" }), "Team 50");
  expect(screen.getAllByRole("row")).toHaveLength(2);
});

test("a member reads the teams, with no way to change them and no call to the people list", async () => {
  workspace.teams.mockResolvedValue([finance]);
  open(false);
  await screen.findByText("Finance");
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByText(/example\.com/)).toBeNull();
  expect(workspace.people).not.toHaveBeenCalled();
});

test("a member with no team is told a manager can create them", async () => {
  workspace.teams.mockResolvedValue([]);
  open(false);
  expect(await screen.findByText("No teams yet. A manager can create them.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a failed load says so and tries again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockRejectedValueOnce(new Error("x")).mockResolvedValue([]);
  open();
  expect(await screen.findByText("Couldn't load the teams.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("No teams yet.")).toBeTruthy();
});

test("creating a team with two people", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockImplementation(async () => {
    workspace.teams.mockResolvedValue([{ id: "n", name: "Ops", description: "", permissions: [], people: [ana, cleo] }]);
    return { id: "n" };
  });
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog", { name: "New team" });
  const name = within(dialog).getByRole("textbox", { name: "Name" });
  expect(document.activeElement).toBe(name);
  expect(within(dialog).queryByRole("textbox", { name: "Filter people" })).toBeNull();
  await user.type(name, "  Ops ");
  const people = within(dialog).getByRole("group", { name: "People" });
  await user.click(within(people).getByRole("checkbox", { name: /Ana Diaz/ }));
  await user.click(within(people).getByRole("checkbox", { name: /Cleo Ng/ }));
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(workspace.createTeam.mock.calls[0]?.[0]).toEqual({ name: "Ops", people: ["ana", "cleo"] });
  expect(await screen.findByRole("status")).toHaveProperty("textContent", "Team Ops created.");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("row", { name: /Ops/ }));
});

test("editing sends only what changed, computed from what the dialog loaded", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([{ ...finance, people: [ana, ben] }]);
  workspace.people.mockResolvedValue(everyone);
  workspace.updateTeam.mockResolvedValue({ id: "t1" });
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit Finance" });
  const people = within(dialog).getByRole("group", { name: "People" });
  expect(within(people).getByRole("checkbox", { name: /Ana Diaz/ })).toHaveProperty("checked", true);
  await user.click(within(people).getByRole("checkbox", { name: /Ben Okafor/ }));
  await user.click(within(people).getByRole("checkbox", { name: /Dan Roe/ }));
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(workspace.updateTeam.mock.calls[0]?.[0]).toEqual({ id: "t1", add: ["dan"], remove: ["ben"] });
  expect((await screen.findByRole("status")).textContent).toBe("Team Finance saved.");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions for Finance" }));
});

test("more than eight people get a filter that announces how many are shown", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ ...ana, userId: `u${i}`, name: `Person ${i}`, email: `p${i}@example.com` })));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Filter people" }), "Person 1");
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
  expect(within(dialog).getByText("1 person shown").closest("[aria-live]")?.getAttribute("aria-live")).toBe("polite");
});

test("a missing name and too long texts are said in place, with the first field focused", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  const name = within(dialog).getByRole("textbox", { name: "Name" });
  expect(within(dialog).getByText("Give the team a name.")).toBeTruthy();
  expect(name.getAttribute("aria-describedby")).toContain(within(dialog).getByText("Give the team a name.").id);
  expect(document.activeElement).toBe(name);
  await user.click(name);
  await user.paste("a".repeat(81));
  const description = within(dialog).getByRole("textbox", { name: "Description" });
  await user.click(description);
  await user.paste("b".repeat(501));
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(within(dialog).getByText("At most 80 characters.")).toBeTruthy();
  expect(within(dialog).getByText("At most 500 characters.")).toBeTruthy();
  expect(workspace.createTeam).not.toHaveBeenCalled();
});

const refuse = (code: string) => Object.assign(new Error("server words"), { code, defined: true });

test("a name another team has is refused on the name, and the dialog keeps its fields", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockRejectedValue(refuse("CONFLICT"));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("checkbox", { name: /Ana Diaz/ }));
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("Another team is already called Ops.")).toBeTruthy();
  expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Name" }));
  expect(within(dialog).getByRole("checkbox", { name: /Ana Diaz/ })).toHaveProperty("checked", true);
});

test("a built-in team's name is refused on the name, as kept rather than taken", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockRejectedValue(Object.assign(refuse("CONFLICT"), { data: { key: "workspace.teamNameKept" } }));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Managers");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("This name is kept for a built-in team. Choose another.")).toBeTruthy();
  expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Name" }));
});

test("someone who left is refused, and the people are loaded again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockRejectedValue(refuse("BAD_REQUEST"));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("Someone you picked is no longer in this workspace. The list is up to date: check it and save again.")).toBeTruthy();
  expect(workspace.people).toHaveBeenCalledTimes(2);
});

test("a team deleted meanwhile cannot be saved, and the list is loaded again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.people.mockResolvedValue(everyone);
  workspace.updateTeam.mockRejectedValue(refuse("NOT_FOUND"));
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "2");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(await within(dialog).findByText("This team was deleted. Your changes weren't saved.")).toBeTruthy();
  expect(within(dialog).queryByRole("button", { name: "Save" })).toBeNull();
  expect(workspace.teams).toHaveBeenCalledTimes(2);
  await user.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("someone who lost the manager role is told so", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockRejectedValue(refuse("FORBIDDEN"));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("Only managers change teams.")).toBeTruthy();
});

test("deleting a team confirms, says its people stay, and announces it", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.deleteTeam.mockImplementation(async () => {
    workspace.teams.mockResolvedValue([]);
    return { id: "t1" };
  });
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete the team Finance?" });
  expect(within(dialog).getByText("Its 5 people stay in the workspace. Nothing uses this team yet.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Delete team" }));
  expect(workspace.deleteTeam.mock.calls[0]?.[0]).toEqual({ id: "t1" });
  expect((await screen.findByRole("status")).textContent).toBe("Team Finance deleted.");
  expect(await screen.findByText("No teams yet.")).toBeTruthy();
});

test("Enter in the people filter filters, it doesn't save the team", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ ...ana, userId: `u${i}`, name: `Person ${i}`, email: `p${i}@example.com` })));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.type(within(dialog).getByRole("textbox", { name: "Filter people" }), "Person 1{Enter}");
  expect(workspace.createTeam).not.toHaveBeenCalled();
});

test("while a save is pending its dialog can't be closed, and it closes when the save ends", async () => {
  const user = userEvent.setup();
  let finish: (value: { id: string }) => void = () => {};
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue(everyone);
  workspace.createTeam.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  finish({ id: "n" });
  expect(await screen.findByText("Team Ops created.")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("while a delete is pending its confirmation can't be closed", async () => {
  const user = userEvent.setup();
  let finish: (value: { id: string }) => void = () => {};
  workspace.teams.mockResolvedValue([finance]);
  workspace.deleteTeam.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete team" }));
  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  workspace.teams.mockResolvedValue([]);
  finish({ id: "t1" });
  expect(await screen.findByText("Team Finance deleted.")).toBeTruthy();
});

test("a member reads every name and the whole description", async () => {
  workspace.teams.mockResolvedValue([{ ...finance, description: "A long description ".repeat(10).trim() }]);
  open(false);
  const row = (await screen.findAllByRole("row"))[1]!;
  expect(within(row).getByText("Ana Diaz, Ben Okafor, Cleo Ng, Dan Roe, Eve Li")).toBeTruthy();
  expect(within(row).getByText("A long description ".repeat(10).trim())).toBeTruthy();
  expect(within(row).queryByText(/more/)).toBeNull();
});

test("Cancel in the delete confirmation returns focus to the row's Actions button", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions for Finance" }));
});

test("when the team is gone as its dialog closes, focus lands on the section heading", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.people.mockResolvedValue(everyone);
  workspace.updateTeam.mockRejectedValue(refuse("NOT_FOUND"));
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog");
  workspace.teams.mockResolvedValue([]);
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "2");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await user.click(await within(dialog).findByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2, name: "Teams" }));
});

test("a failed delete says it couldn't delete, or that only managers change teams", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  // As the server sends them: not marked defined.
  const refused = (code: string) => Object.assign(new Error("server words"), { code });
  workspace.deleteTeam.mockRejectedValueOnce(refused("INTERNAL_SERVER_ERROR")).mockRejectedValueOnce(refused("FORBIDDEN"));
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete team" }));
  expect(await within(dialog).findByText("Couldn't delete the team. Try again.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Delete team" }));
  expect(await within(dialog).findByText(/Only managers/)).toBeTruthy();
});

test("the same message twice is announced twice", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.people.mockResolvedValue(everyone);
  workspace.updateTeam.mockResolvedValue({ id: "t1" });
  open();
  const status = await screen.findByRole("status");
  const heard: string[] = [];
  new MutationObserver(() => heard.push(status.textContent ?? "")).observe(status, { childList: true, characterData: true, subtree: true });
  for (let i = 0; i < 2; i++) {
    await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(status.textContent).toBe("Team Finance saved."));
  }
  expect(heard).toEqual(["Team Finance saved.", "", "Team Finance saved."]);
});
