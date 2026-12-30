// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { TeamsSection } = await import("./TeamsSection.tsx");
const { setWorkspace } = await import("../../lib/api.ts");
type Permission = import("../../lib/workspace.tsx").Permission;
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
  permissions: ["audit", "plugins"] as Permission[],
  people: [ana, ben, cleo, dan, eve].map(({ userId, name }) => ({ userId, name })),
};
const support = { id: "t2", name: "Support", description: "", permissions: [] as Permission[], people: [] };
const ALL: Permission[] = ["people", "teams", "audit", "budgets", "settings", "tools", "plugins", "runners", "harnesses", "oversee"];

/** The built-in teams as `workspace.builtinTeams` answers: Admins hold all, Managers all, Members `members`. */
function builtin(viewerIsAdmin: boolean, members: Permission[] = []) {
  return {
    viewerIsAdmin,
    teams: [
      {
        builtin: "admins" as const,
        id: "ta",
        permissions: ALL,
        people: [
          { userId: "owner", name: "Omar Bell", organizationOwner: true },
          { userId: "ana", name: "Ana Diaz", organizationOwner: false },
        ],
      },
      { builtin: "managers" as const, id: "tm", permissions: ALL, people: [] },
      { builtin: "members" as const, id: null, permissions: members, people: [] },
    ],
  };
}

function open(manager = true, { admin = manager, viewerId = "ana" }: { admin?: boolean; viewerId?: string } = {}) {
  if (!workspace.builtinTeams.getMockImplementation()) workspace.builtinTeams.mockResolvedValue(builtin(admin));
  setWorkspace(scope);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TeamsSection scope={scope} manager={manager} viewerId={viewerId} />
    </QueryClientProvider>,
  );
  return client;
}
const everyone = [ana, ben, cleo, dan, eve];
const candidates = everyone.map(({ userId, name }) => ({ id: userId, name, readOnly: false }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const refuse = (code: string) => Object.assign(new Error("server words"), { code, defined: true });
const column = (name: string) => screen.getAllByRole("columnheader").findIndex((th) => th.textContent?.startsWith(name));
/** The grid's answer for one team and permission: its cell. */
const cellOf = (team: string, permission: string) => {
  const row = screen.getAllByRole("row").find((tr) => within(tr).queryByRole("rowheader")?.textContent?.startsWith(permission))!;
  return within(row).getAllByRole("cell")[column(team) - 1]!;
};

test("with no custom team, the four built-in columns show, permissions down the side with what each lets someone do", async () => {
  workspace.teams.mockResolvedValue([]);
  open();
  expect(await screen.findByRole("heading", { level: 2, name: "Teams and permissions" })).toBeTruthy();
  const table = await screen.findByRole("table", { name: "Teams and permissions" });
  const heads = within(table)
    .getAllByRole("columnheader")
    .map((th) => th.textContent);
  expect(heads[0]).toBe("Permission");
  expect(heads.slice(1).map((h) => h?.split(/(?=[A-Z][a-z]+ )|Everything|Manager role|Member role|Can view/)[0])).toEqual([
    "Admins",
    "Managers",
    "Members",
    "Read-only",
  ]);
  expect(within(table).getAllByRole("rowheader")).toHaveLength(11);
  expect(within(table).getByRole("rowheader", { name: /^Install plugins\s*Marketplaces, and installing/ })).toBeTruthy();
  expect(screen.queryByText("No teams yet.")).toBeNull();
  expect(screen.getByRole("button", { name: "New team" })).toBeTruthy();
});

test("an Admin ticks a box: it saves alone, and the status says what changed", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance, support]);
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  expect(box).toHaveProperty("checked", false);
  await user.click(box);
  expect(box).toHaveProperty("checked", true);
  expect(workspace.setTeamPermission.mock.calls[0]?.[0]).toEqual({ team: "members", permission: "plugins", held: true });
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. Members: Install plugins is now on."));
  await user.click(screen.getByRole("checkbox", { name: "Finance: Read the Audit" }));
  expect(workspace.setTeamPermission.mock.calls[1]?.[0]).toEqual({ team: "t1", permission: "audit", held: false });
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. Finance: Read the Audit is now off."));
  // Nothing moved the focus.
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Finance: Read the Audit" }));
});

test("a tick then an untick reach the server one after the other, in click order", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance, support]);
  let grant: (result: { changed: boolean }) => void = () => {};
  workspace.setTeamPermission.mockImplementationOnce(() => new Promise((resolve) => (grant = resolve)));
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  await user.click(box);
  await user.click(box);
  expect(box).toHaveProperty("checked", false);
  expect(workspace.setTeamPermission).toHaveBeenCalledTimes(1);
  grant({ changed: true });
  await waitFor(() => expect(workspace.setTeamPermission).toHaveBeenCalledTimes(2));
  expect(workspace.setTeamPermission.mock.calls[1]?.[0]).toEqual({ team: "members", permission: "plugins", held: false });
});

test("a tick still queued when the tab moves to another workspace isn't sent there", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance, support]);
  let grant: (result: { changed: boolean }) => void = () => {};
  workspace.setTeamPermission.mockImplementationOnce(() => new Promise((resolve) => (grant = resolve)));
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  await user.click(box);
  await user.click(box);
  setWorkspace({ organizationId: "org", workspaceId: "other" });
  grant({ changed: true });
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Members: Install plugins"));
  expect(workspace.setTeamPermission).toHaveBeenCalledTimes(1);
});

test("a page that names no workspace still saves a tick: the server takes the person's only one", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance, support]);
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  open();
  setWorkspace(null);
  await user.click(await screen.findByRole("checkbox", { name: "Members: Install plugins" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. Members: Install plugins is now on."));
});

test("a read already on its way when a box is ticked doesn't put the box back", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance, support]);
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  const client = open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  // The bell's push reads the teams again, and its answer, from before the tick, comes after it.
  let answer: (value: ReturnType<typeof builtin>) => void = () => {};
  workspace.builtinTeams.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  void client.invalidateQueries();
  await waitFor(() => expect(workspace.builtinTeams).toHaveBeenCalledTimes(2));
  await user.click(box);
  answer(builtin(true));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. Members: Install plugins is now on."));
  expect(box).toHaveProperty("checked", true);
});

test("a box shows its tick in the click's own render, before the save starts", async () => {
  workspace.teams.mockResolvedValue([finance, support]);
  workspace.setTeamPermission.mockResolvedValue({ changed: true });
  open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  fireEvent.click(box);
  expect(box).toHaveProperty("checked", true);
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. Members: Install plugins is now on."));
  expect(box).toHaveProperty("checked", true);
});

test("Admins' boxes stay ticked and say why, and Read-only has none", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  open();
  const box = await screen.findByRole("checkbox", { name: "Admins: Manage runners" });
  expect(box.getAttribute("aria-disabled")).toBe("true");
  expect(box.getAttribute("aria-describedby")).toBe("team-text-admins");
  expect(document.getElementById("team-text-admins")?.textContent).toBe("Everything, always");
  await user.click(box);
  expect(box).toHaveProperty("checked", true);
  expect(workspace.setTeamPermission).not.toHaveBeenCalled();
  expect(screen.queryByRole("checkbox", { name: /^Read-only/ })).toBeNull();
  expect(cellOf("Read-only", "Manage runners").textContent).toBe("–Read-only: Manage runners: Never");
});

test("a failed save puts the box back and offers to try again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.setTeamPermission.mockRejectedValueOnce(refuse("INTERNAL_SERVER_ERROR")).mockResolvedValue({ changed: true });
  open();
  const box = await screen.findByRole("checkbox", { name: "Members: Install plugins" });
  await user.click(box);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn't save. Members: Install plugins stays off.");
  expect(box).toHaveProperty("checked", false);
  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(box).toHaveProperty("checked", true));
  expect(workspace.setTeamPermission).toHaveBeenCalledTimes(2);
});

test("an Admin who is no longer one is refused, and the page turns read-only", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.builtinTeams.mockResolvedValueOnce(builtin(true)).mockResolvedValue(builtin(false));
  workspace.setTeamPermission.mockRejectedValue(Object.assign(refuse("FORBIDDEN"), { data: { key: "workspace.adminOnly" } }));
  open();
  await user.click(await screen.findByRole("checkbox", { name: "Members: Install plugins" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Only Admins change what a team can do. Your view is now read-only.");
  await waitFor(() => expect(screen.queryAllByRole("checkbox")).toHaveLength(0));
  expect(cellOf("Members", "Install plugins").textContent).toBe("Members: Install plugins: No");
  await user.click(screen.getByRole("button", { name: "Show the table" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
});

test("someone else's change shows in place, marked, and is said without moving the focus", async () => {
  workspace.teams.mockResolvedValue([finance]);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  workspace.builtinTeams.mockResolvedValue(builtin(true));
  render(
    <QueryClientProvider client={client}>
      <TeamsSection scope={scope} manager viewerId="ana" />
    </QueryClientProvider>,
  );
  const box = await screen.findByRole("checkbox", { name: "Members: Set up tools" });
  box.focus();
  workspace.builtinTeams.mockResolvedValue(builtin(true, ["tools"]));
  await client.invalidateQueries();
  await waitFor(() => expect(box).toHaveProperty("checked", true));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Changed by someone else: Members: Set up tools is now on."));
  expect(box.closest("label")?.className).toContain("bg-active");
  expect(document.activeElement).toBe(box);
});

test("a person who isn't an Admin reads Yes and No, and is told who changes them", async () => {
  workspace.teams.mockResolvedValue([finance]);
  open(false);
  await screen.findByRole("table");
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  expect(screen.getByText(/Only Admins change what a team can do\./)).toBeTruthy();
  expect(cellOf("Finance", "Read the Audit").textContent).toBe("Finance: Read the Audit: Yes");
  expect(cellOf("Finance", "Manage runners").textContent).toBe("Finance: Manage runners: No");
  expect(screen.queryByRole("button", { name: "Change Admins" })).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(workspace.people).not.toHaveBeenCalled();
  expect(workspace.teamCandidates).not.toHaveBeenCalled();
});

test("the People row names Admins, the owner first and said as such, roles' teams by role, and custom teams in short", async () => {
  workspace.teams.mockResolvedValue([finance, support]);
  open();
  await screen.findByRole("table");
  const row = screen.getAllByRole("row").at(-1)!;
  const cells = within(row).getAllByRole("cell");
  expect(cells[0]!.textContent).toBe("Omar BellOrganization's ownerAna Diaz");
  expect(cells[1]!.textContent).toBe("By role");
  expect(cells[3]!.textContent).toBe("By role");
  expect(cells[4]!.textContent).toBe("Ana Diaz, Ben Okafor and 3 more");
  expect(cells[5]!.textContent).toBe("Nobody yet");
});

test("a failed load says so and tries again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockRejectedValueOnce(new Error("x")).mockResolvedValue([]);
  open();
  expect(screen.getByText("Loading teams and permissions…")).toBeTruthy();
  expect(await screen.findByText("Couldn't load teams and permissions.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("table")).toBeTruthy();
});

test("creating a team with two people", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.teamCandidates.mockResolvedValue(candidates);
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
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Team Ops created."));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("columnheader", { name: /Ops/ })));
});

test("editing sends only what changed, computed from what the dialog loaded", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([{ ...finance, people: [ana, ben] }]);
  workspace.teamCandidates.mockResolvedValue(candidates);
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
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Team Finance saved."));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions for Finance" }));
});

test("more than eight people get a filter that announces how many are shown", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.teamCandidates.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ id: `u${i}`, name: `Person ${i}`, readOnly: false })));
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
  workspace.teamCandidates.mockResolvedValue(candidates);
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

test("a name another team has is refused on the name, and the dialog keeps its fields", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.teamCandidates.mockResolvedValue(candidates);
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
  workspace.teamCandidates.mockResolvedValue(candidates);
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
  workspace.teamCandidates.mockResolvedValue(candidates);
  workspace.createTeam.mockRejectedValue(refuse("BAD_REQUEST"));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("Someone you picked is no longer in this workspace. The list is up to date: check it and save again.")).toBeTruthy();
  expect(workspace.teamCandidates).toHaveBeenCalledTimes(2);
});

test("a team deleted meanwhile cannot be saved, and the list is loaded again", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.teamCandidates.mockResolvedValue(candidates);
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

test("someone who lost Manage teams is told so", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.teamCandidates.mockResolvedValue(candidates);
  workspace.createTeam.mockRejectedValue(refuse("FORBIDDEN"));
  open();
  await user.click(await screen.findByRole("button", { name: "New team" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ops");
  await user.click(within(dialog).getByRole("button", { name: "Create team" }));
  expect(await within(dialog).findByText("You no longer have Manage teams, so you can't change teams.")).toBeTruthy();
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
  expect(within(dialog).getByText("Its 5 people stay in the workspace, without what this team gives.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Delete team" }));
  expect(workspace.deleteTeam.mock.calls[0]?.[0]).toEqual({ id: "t1" });
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Team Finance deleted."));
  expect(screen.queryByRole("columnheader", { name: /Finance/ })).toBeNull();
});

test("Enter in the people filter filters, it doesn't save the team", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([]);
  workspace.teamCandidates.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ id: `u${i}`, name: `Person ${i}`, readOnly: false })));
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
  workspace.teamCandidates.mockResolvedValue(candidates);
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
  await waitFor(() => expect(screen.getByText("Team Ops created.")).toBeTruthy());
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
  await waitFor(() => expect(screen.getByText("Team Finance deleted.")).toBeTruthy());
});

test("someone who can't change teams reads every name", async () => {
  workspace.teams.mockResolvedValue([finance]);
  open(false);
  await screen.findByRole("table");
  const row = screen.getAllByRole("row").at(-1)!;
  expect(within(row).getByText("Ana Diaz, Ben Okafor, Cleo Ng, Dan Roe, Eve Li")).toBeTruthy();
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
  workspace.teamCandidates.mockResolvedValue(candidates);
  workspace.updateTeam.mockRejectedValue(refuse("NOT_FOUND"));
  open();
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog");
  workspace.teams.mockResolvedValue([]);
  await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "2");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await user.click(await within(dialog).findByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2, name: "Teams and permissions" }));
});

test("a failed delete says it couldn't delete, or that Manage teams is gone", async () => {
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
  expect(await within(dialog).findByText(/no longer have Manage teams/)).toBeTruthy();
});

test("the same message twice is announced twice", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([finance]);
  workspace.teamCandidates.mockResolvedValue(candidates);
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

test("on a phone, each team is a card closed on what it can do, opened with a tap", async () => {
  const user = userEvent.setup();
  const was = window.matchMedia;
  window.matchMedia = (() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) as never;
  try {
    workspace.teams.mockResolvedValue([finance]);
    workspace.setTeamPermission.mockResolvedValue({ changed: true });
    open();
    const members = await screen.findByRole("button", { name: /^Members/ });
    expect(screen.queryByRole("table")).toBeNull();
    expect(members.getAttribute("aria-expanded")).toBe("false");
    expect(members.textContent).toBe("MembersNothing more than everyone");
    expect(screen.getByRole("button", { name: /^Admins/ }).textContent).toBe("AdminsEverything");
    expect(screen.getByRole("button", { name: /^Finance/ }).textContent).toBe("FinanceRead the Audit and Install plugins");
    expect(screen.queryByRole("checkbox", { name: "Members: Install plugins" })).toBeNull();
    await user.click(members);
    expect(members.getAttribute("aria-expanded")).toBe("true");
    await user.click(screen.getByRole("checkbox", { name: "Members: Install plugins" }));
    expect(workspace.setTeamPermission.mock.calls[0]?.[0]).toEqual({ team: "members", permission: "plugins", held: true });
    expect(screen.getByRole("button", { name: "Change Admins" })).toBeTruthy();
  } finally {
    window.matchMedia = was;
  }
});

test("Change Admins: the owner first and always in, no Read-only person, a warning when removing oneself", async () => {
  const user = userEvent.setup();
  const owner = { ...ana, userId: "owner", name: "Omar Bell", email: "r@example.com", role: "owner" as const };
  const rita = { ...ana, userId: "rita", name: "Rita Read", email: "rita@example.com", role: "reader" as const };
  workspace.teams.mockResolvedValue([]);
  workspace.people.mockResolvedValue([ana, ben, rita, owner]);
  workspace.updateAdmins.mockResolvedValue({ changed: true });
  open();
  await user.click(await screen.findByRole("button", { name: "Change Admins" }));
  const dialog = await screen.findByRole("dialog", { name: "Admins" });
  const boxes = within(dialog).getAllByRole("checkbox");
  expect(boxes.map((b) => b.closest("label")?.textContent)).toEqual(["Omar BellOrganization's owner", "Ana DiazYou", "Ben Okafor"]);
  expect(boxes[0]!.getAttribute("aria-disabled")).toBe("true");
  expect(within(dialog).getByText("Read-only people can't be Admins, so they aren't listed.")).toBeTruthy();
  await user.click(boxes[0]!);
  expect(boxes[0]).toHaveProperty("checked", true);
  await user.click(boxes[1]!);
  expect(within(dialog).getByText("You won't be able to add yourself back.")).toBeTruthy();
  await user.click(boxes[2]!);
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(workspace.updateAdmins.mock.calls[0]?.[0]).toEqual({ add: ["ben"], remove: ["ana"] });
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Admins saved."));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change Admins" }));
});

test("a team dialog says what the team gives, and someone who doesn't hold it may remove people but not add any", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([{ ...finance, people: [ana, ben] }]);
  workspace.teamCandidates.mockResolvedValue(candidates);
  workspace.updateTeam.mockResolvedValue({ id: "t1" });
  open(true, { admin: false });
  await user.click(await screen.findByRole("button", { name: "Actions for Finance" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit Finance" });
  expect(within(dialog).getByText("People in Finance can: Read the Audit and Install plugins.")).toBeTruthy();
  const note = within(dialog).getByText(
    "You don't hold Read the Audit and Install plugins, so you can't add people to Finance. You can remove people. An Admin can add them.",
  );
  const cleoBox = within(dialog).getByRole("checkbox", { name: /Cleo Ng/ });
  expect(cleoBox.getAttribute("aria-disabled")).toBe("true");
  expect(cleoBox.getAttribute("aria-describedby")).toBe(note.id);
  expect(within(dialog).getAllByText("Can't add")).toHaveLength(3);
  expect(within(dialog).getByText("The Audit records who you add or remove.")).toBeTruthy();
  await user.click(cleoBox);
  expect(cleoBox).toHaveProperty("checked", false);
  await user.click(within(dialog).getByRole("checkbox", { name: /Ben Okafor/ }));
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(workspace.updateTeam.mock.calls[0]?.[0]).toEqual({ id: "t1", remove: ["ben"] });
});

test("an add refused because the team gives more than the person holds says so and keeps the form", async () => {
  const user = userEvent.setup();
  workspace.teams.mockResolvedValue([support]);
  workspace.teamCandidates.mockResolvedValue(candidates);
  workspace.updateTeam.mockRejectedValue(Object.assign(refuse("FORBIDDEN"), { data: { key: "workspace.teamGivesMore" } }));
  open(true, { admin: false });
  await user.click(await screen.findByRole("button", { name: "Actions for Support" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("checkbox", { name: /Cleo Ng/ }));
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(
    await within(dialog).findByText("Support can do things you can't, so only an Admin can add people to it. Your other changes are still in the form."),
  ).toBeTruthy();
  expect(within(dialog).getByRole("checkbox", { name: /Cleo Ng/ })).toHaveProperty("checked", true);
});
