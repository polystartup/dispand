// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../lib/query-client.ts";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../test/permissions.ts";
import type { Permission } from "../lib/workspace.tsx";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { workspace, organization } = fake;
const invalidate = vi.fn();
const search = vi.fn<() => { person?: string }>();
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => search() ?? {} }),
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate }),
  useRouteContext: () => "viewer",
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { forgetHandover, useHandover } = await import("../lib/handover-notice.ts");
const { Route } = await import("./_app.settings.people.tsx");
const scope = { workspaceId: "w", organizationId: "o" };
const managedScope = { ...scope, workspaceName: "Engineering", organizationName: "Northwind" };
const owner = { userId: "owner", name: "Ada", email: "ada@example.com", twoFactor: false, teams: [], role: "owner" as const };
const member = { userId: "member", name: "Sam", email: "sam@example.com", twoFactor: false, teams: [], role: "member" as const };
/** The owner's organization, whose list says who belongs to another one too. */
const directoryOf = (...people: { userId: string; name: string; email: string; role: "owner" | "manager" | "member"; elsewhere?: boolean }[]) => ({
  workspaces: [],
  people: people.map(({ userId, name, email, role, elsewhere = false }) => ({
    userId,
    name,
    email,
    role: role === "owner" ? role : ("member" as const),
    elsewhere,
    workspaces: [],
  })),
});

afterEach(() => {
  cleanup();
  forgetHandover();
  vi.resetAllMocks();
});

type Workspace = { organizationId: string; workspaceId: string; name: string; role: "owner" | "manager" | "member" | "reader"; permissions?: Permission[] };

/** The workspaces as the server lists them: each with what its role holds. */
const withPermissions = (workspaces: Workspace[]) => workspaces.map((w) => ({ ...w, permissions: w.permissions ?? permissionsAt(w.role) }));

/** Has the open page's root read the person's workspaces again, as `router.invalidate()` does. */
let readRoles: (workspaces: Workspace[]) => void;

function open(workspaces: Workspace[] = [{ ...scope, name: "Engineering", role: "owner" }]) {
  // The organization's data retention, shown to its owner below the directory.
  if (!organization.retention.getMockImplementation()) organization.retention.mockResolvedValue({ personDays: 90, auditDays: 730, contentDays: 90 });
  workspace.invitations.mockResolvedValue([]);
  if (!workspace.invitationEmail.getMockImplementation()) workspace.invitationEmail.mockResolvedValue({ offered: false });
  if (!workspace.teams.getMockImplementation()) workspace.teams.mockResolvedValue([]);
  if (!workspace.builtinTeams.getMockImplementation())
    workspace.builtinTeams.mockResolvedValue({
      viewerIsAdmin: workspaces[0]?.role === "owner",
      teams: (["admins", "managers", "members"] as const).map((builtin) => ({ builtin, id: null, permissions: [], people: [] })),
    });
  // An owner's page also lists the people the organization deleted: none, unless a test says so.
  if (!organization.archived.getMockImplementation()) organization.archived.mockResolvedValue([]);
  if (!organization.directory.getMockImplementation()) organization.directory.mockResolvedValue({ workspaces: [], people: [] });
  // Deleting a workspace is offered on an install with several: not here, unless a test says so.
  if (!organization.workspaceDeletion.getMockImplementation()) organization.workspaceDeletion.mockResolvedValue({ offered: false });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const Page = Route.options.component as () => React.JSX.Element;
  // The tab works in `w`; WorkspaceScope's own cache is unused here, the page reads `client`.
  function Tab() {
    const [read, setRead] = useState(() => withPermissions(workspaces));
    readRoles = (next) => setRead(withPermissions(next));
    return (
      <WorkspaceScope workspaces={read} w="w">
        <QueryClientProvider client={client}>
          <Page />
        </QueryClientProvider>
      </WorkspaceScope>
    );
  }
  render(<Tab />);
  return client;
}

test("a person selected in workspace search receives focus in the directory", async () => {
  search.mockReturnValue({ person: member.userId });
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  open();
  const row = (await screen.findByText("sam@example.com")).closest("li");
  expect(document.activeElement).toBe(row);
});

test("removing a member confirms the identity and refreshes access; ownership is inherited", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  let finish!: (value: { removed: boolean }) => void;
  workspace.removePerson.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(within(dialog).getByText(/sam@example.com/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(workspace.removePerson).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Remove access for Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove access" }));
  const progress = await screen.findByText("Removing access for Sam…");
  await vi.waitFor(() => expect(document.activeElement).toBe(progress));
  workspace.people.mockResolvedValue([owner]);
  finish({ removed: true });
  expect(await screen.findByText("Access removed for Sam.")).toBe(document.activeElement);
  expect(workspace.removePerson.mock.calls[0]?.[0]).toEqual({ ...scope, userId: member.userId });
  expect(screen.queryByText(member.email)).toBeNull();
  expect(screen.queryByRole("button", { name: /Ada/ })).toBeNull();
});

test("a member who holds Invite and remove people through a team sees the directory and the invitations, by the workspace's name", async () => {
  workspace.people.mockResolvedValue([owner, member]);
  open([{ ...scope, name: "Engineering", role: "member", permissions: ["people"] }]);
  expect(await screen.findByText("sam@example.com")).toBeTruthy();
  expect(workspace.people.mock.calls[0]?.[0]).toEqual(scope);
  expect(workspace.invitations.mock.calls[0]?.[0]).toEqual(scope);
  await userEvent.click(screen.getByRole("button", { name: "Invite person" }));
  expect(screen.getByRole("dialog").textContent).toContain("Invite someone to Engineering. A new link");
  // The names a manager renames are a manager's: a member's page doesn't ask for them.
  expect(workspace.managed).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Names" })).toBeNull();
});

test("a manager whose teams no longer give Invite and remove people sees the teams, not the directory", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  open([{ ...scope, name: "Engineering", role: "manager", permissions: ["teams"] }]);
  expect(await screen.findByRole("heading", { level: 2, name: "Teams and permissions" })).toBeTruthy();
  expect(screen.queryByText("Pending invitations")).toBeNull();
  expect(workspace.people).not.toHaveBeenCalled();
  expect(workspace.invitations).not.toHaveBeenCalled();
});

test("a denied refresh clears the directory, including an open confirmation", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  const client = open();
  await userEvent.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  workspace.people.mockRejectedValue(new Error("Access denied"));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText(member.email)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  workspace.people.mockResolvedValue([owner, member]);
  await act(() => client.invalidateQueries());
  expect(await screen.findByText(member.email)).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("an open invitation dialog stays when the page's own read fails in the background", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner]);
  const client = open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  await user.type(screen.getByLabelText("Email address"), "sam@example.com");
  workspace.managed.mockRejectedValue(new Error("offline"));
  await act(() => client.invalidateQueries());
  expect(screen.getByLabelText<HTMLInputElement>("Email address").value).toBe("sam@example.com");
});

test("submitting closes the dialog and a later failure is announced in the directory", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  let fail!: () => void;
  workspace.removePerson.mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error("Offline"));
      }),
  );
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove access" }));
  expect(await screen.findByText("Removing access for Sam…")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  fail();
  expect((await screen.findByRole("alert")).textContent).toContain("Could not remove access.");
});

test("with several managed workspaces, the directory is the tab's workspace's", async () => {
  workspace.managed.mockResolvedValue([{ ...managedScope, workspaceId: "other", workspaceName: "Sales" }, managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  open();
  expect(await screen.findByText(member.email)).toBeTruthy();
  expect(workspace.people.mock.calls.map((call) => call[0])).toEqual([scope]);
});

test("the organization's owner deletes a person after a confirmation that says how long they can be restored", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  organization.retention.mockResolvedValue({ personDays: 30, auditDays: 730, contentDays: 90 });
  organization.archived.mockResolvedValue([]);
  organization.archiveMember.mockResolvedValue({ archived: true });
  // Delete is in the organization's members list.
  organization.directory.mockResolvedValue({
    workspaces: [{ workspaceId: "w", name: "Engineering" }],
    people: [
      { userId: "owner", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [] },
      { userId: "member", name: "Sam", email: "sam@example.com", role: "member", elsewhere: false, workspaces: [{ workspaceId: "w", role: "member" }] },
    ],
  });
  open();
  // No one deletes the organization's owner.
  expect(await screen.findByRole("button", { name: "Delete Sam from the organization" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete Ada from the organization" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete Sam from the organization" }));
  const dialog = screen.getByRole("dialog", { name: "Delete Sam?" });
  expect(within(dialog).getByText(/after 30 days/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(organization.archiveMember).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Delete Sam from the organization" }));
  workspace.people.mockResolvedValue([owner]);
  organization.directory.mockResolvedValue({
    workspaces: [{ workspaceId: "w", name: "Engineering" }],
    people: [{ userId: "owner", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [] }],
  });
  organization.archived.mockResolvedValue([{ userId: "member", name: "Sam", email: "sam@example.com", archivedAt: new Date(), purgeAfter: new Date() }]);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  expect(await screen.findByText("Sam deleted.")).toBeTruthy();
  expect(organization.archiveMember.mock.calls[0]?.[0]).toEqual({ userId: "member" });
  // Now in Deleted people, restorable.
  expect(await screen.findByRole("button", { name: "Restore Sam" })).toBeTruthy();
});

test("the owner sees who has two-factor on, and turns a member's off after a confirmation; never their own", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([
    { ...owner, twoFactor: true },
    { ...member, twoFactor: true },
    { ...member, userId: "eve", name: "Eve", email: "eve@example.com" },
  ]);
  organization.directory.mockResolvedValue(directoryOf(owner, member));
  let done!: () => void;
  organization.disableTwoFactor.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = () => resolve({ disabled: true });
      }),
  );
  open();
  const turnOff = await screen.findByRole("button", { name: "Turn off two-factor sign-in for Sam" });
  const row = async (email: string) => within((await screen.findAllByText(email))[0]!.closest("li")!);
  expect((await row(member.email)).getByText("Two-factor sign-in")).toBeTruthy();
  expect((await row(member.email)).getByText("On")).toBeTruthy();
  // "Off" for a screen reader, a dash for the eye.
  expect((await row("eve@example.com")).getByText("Off").className).toContain("sr-only");
  expect((await row("eve@example.com")).getByText("Off").previousElementSibling?.getAttribute("aria-hidden")).toBe("true");
  expect(screen.queryByRole("button", { name: "Turn off two-factor sign-in for Ada" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Turn off two-factor sign-in for Eve" })).toBeNull();

  await user.click(turnOff);
  const dialog = screen.getByRole("dialog", { name: "Turn off two-factor sign-in for Sam?" });
  expect(
    within(dialog).getByText("Sam will sign in with their password only until they turn it on again. Do this only once you know it is them asking."),
  ).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(organization.disableTwoFactor).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Turn off two-factor sign-in for Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Turn off two-factor sign-in" }));
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Turning off two-factor sign-in for Sam…"));
  expect(organization.disableTwoFactor.mock.calls[0]?.[0]).toEqual({ userId: "member" });
  workspace.people.mockResolvedValue([{ ...owner, twoFactor: true }, member]);
  done();
  expect(await screen.findByText("Two-factor sign-in turned off for Sam.")).toBe(document.activeElement);
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Turn off two-factor sign-in for Sam" })).toBeNull());
});

test("a refusal to turn a member's two-factor off says the server's reason", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, { ...member, twoFactor: true }]);
  organization.directory.mockResolvedValue(directoryOf(owner, member));
  organization.disableTwoFactor.mockRejectedValue(new Error("This person belongs to another organization too."));
  open();
  await user.click(await screen.findByRole("button", { name: "Turn off two-factor sign-in for Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Turn off two-factor sign-in" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This person belongs to another organization too.");
});

test("the owner is offered no switch-off for a person who belongs to another organization too", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([
    owner,
    { ...member, twoFactor: true },
    { ...member, userId: "eve", name: "Eve", email: "eve@example.com", twoFactor: true },
  ]);
  organization.directory.mockResolvedValue(directoryOf(owner, { ...member, elsewhere: true }, { ...member, userId: "eve", name: "Eve" }));
  open();
  expect(await screen.findByRole("button", { name: "Turn off two-factor sign-in for Eve" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Turn off two-factor sign-in for Sam" })).toBeNull();
});

test("a manager sees who has two-factor on, and can't turn it off", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, { ...member, twoFactor: true }]);
  open([{ ...scope, name: "Engineering", role: "manager" }]);
  expect(await screen.findByText("On")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Turn off two-factor sign-in/ })).toBeNull();
  // The organization's list is its owner's: a manager's page doesn't ask for it.
  expect(organization.directory).not.toHaveBeenCalled();
});

test("handing ownership over reads the person's roles again, then says who owns the organization", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  let done!: () => void;
  organization.transferOwnership.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = () => resolve({ transferred: true });
      }),
  );
  organization.directory.mockResolvedValue({
    workspaces: [{ workspaceId: "w", name: "Engineering" }],
    people: [
      { userId: "owner", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [] },
      { userId: "member", name: "Sam", email: "sam@example.com", role: "member", elsewhere: false, workspaces: [] },
    ],
  });
  open();
  await user.click(await screen.findByRole("button", { name: "Make owner: Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Make owner" }));
  // As over a network: the answer comes once the dialog has closed and given its focus away.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Saving…"));
  done();
  const said = await screen.findByText("Sam now owns the organization.");
  expect(said).toBe(document.activeElement);
  expect(invalidate).toHaveBeenCalledOnce();
  // With no role left, the no-workspace screen that replaces this page says it too.
  expect(renderHook(useHandover).result.current).toBe("Sam");
  // The owner's reads, which would now be refused, aren't made again.
  expect(organization.directory).toHaveBeenCalledOnce();
});

test("the former owner's page follows their new role at once, with no notice of it", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  organization.transferOwnership.mockResolvedValue({ transferred: true });
  organization.directory.mockResolvedValue({
    workspaces: [{ workspaceId: "w", name: "Engineering" }],
    people: [
      { userId: "owner", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [{ workspaceId: "w", role: "member" }] },
      { userId: "member", name: "Sam", email: "sam@example.com", role: "member", elsewhere: false, workspaces: [] },
    ],
  });
  invalidate.mockImplementation(async () => readRoles([{ ...scope, name: "Engineering", role: "member" }]));
  open();
  await user.click(await screen.findByRole("button", { name: "Make owner: Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Make owner" }));
  expect(await screen.findByText("Sam now owns the organization.")).toBe(document.activeElement);
  expect(screen.queryByRole("heading", { name: "Organization members" })).toBeNull();
  expect(screen.queryByText(/Your role in/)).toBeNull();
});

test("a former owner who keeps only Read-only here still sees who now owns the organization, focused", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  let done!: () => void;
  organization.transferOwnership.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = () => resolve({ transferred: true });
      }),
  );
  organization.directory.mockResolvedValue({
    workspaces: [{ workspaceId: "w", name: "Engineering" }],
    people: [
      { userId: "owner", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [{ workspaceId: "w", role: "reader" }] },
      { userId: "member", name: "Sam", email: "sam@example.com", role: "member", elsewhere: false, workspaces: [] },
    ],
  });
  invalidate.mockImplementation(async () => readRoles([{ ...scope, name: "Engineering", role: "reader" }]));
  open();
  await user.click(await screen.findByRole("button", { name: "Make owner: Sam" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Make owner" }));
  // As over a network: the answer comes once the dialog has closed and given its focus away.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Saving…"));
  done();
  expect(await screen.findByText("Sam now owns the organization.")).toBe(document.activeElement);
  // The page keeps the role it opened with, which says it changed, rather than turning to "You can't open this".
  expect(screen.getByText("Your role in Engineering changed. Reload to see what you can do now.")).toBeTruthy();
});

test("a workspace manager who doesn't own the organization sees no Delete and no Deleted people", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.invitations.mockResolvedValue([]);
  workspace.invitationEmail.mockResolvedValue({ offered: false });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ ...scope, name: "Engineering", role: "manager", permissions: permissionsAt("manager") }]} w="w">
      <QueryClientProvider client={client}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect(await screen.findByRole("button", { name: "Remove access for Sam" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete Sam from the organization" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Deleted people" })).toBeNull();
  expect(organization.archived).not.toHaveBeenCalled();
});

test("the organization's owner invites to any of its workspaces; a manager of several, to this one only", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner]);
  const finance = { organizationId: "o", workspaceId: "f", name: "Finance" };
  // Another organization's workspace is never offered.
  const elsewhere = { organizationId: "other", workspaceId: "x", name: "Elsewhere", role: "owner" as const };
  open([{ ...scope, name: "Engineering", role: "owner" }, { ...finance, role: "owner" }, elsewhere]);
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  let dialog = screen.getByRole("dialog");
  expect(
    within(dialog)
      .getAllByRole("combobox")
      .map((c) => c.getAttribute("id")),
  ).toEqual(["invite-role-w", "invite-role-f"]);
  cleanup();

  workspace.managed.mockResolvedValue([{ ...managedScope }]);
  open([
    { ...scope, name: "Engineering", role: "manager" },
    { ...finance, role: "manager" },
  ]);
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  dialog = screen.getByRole("dialog");
  expect(within(dialog).queryAllByRole("combobox")).toEqual([]);
  expect(within(within(dialog).getByRole("group", { name: "Role" })).getAllByRole("radio")).toHaveLength(3);
});

test("a manager renames the workspace, and the organization's owner the organization too; the names are read again", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.rename.mockResolvedValue({ name: "Platform" });
  organization.rename.mockResolvedValue({ name: "Northwind Ltd" });
  open();
  const field = await screen.findByLabelText("Workspace name");
  expect((field as HTMLInputElement).value).toBe("Engineering");
  await user.clear(field);
  await user.type(field, "Platform");
  await user.click(within(field.closest("form")!).getByRole("button", { name: "Save" }));
  expect(workspace.rename).toHaveBeenCalledWith({ name: "Platform" }, expect.anything());
  const org = screen.getByLabelText("Organization name, for all its workspaces");
  await user.clear(org);
  await user.type(org, "Northwind Ltd");
  await user.click(within(org.closest("form")!).getByRole("button", { name: "Save" }));
  expect(organization.rename).toHaveBeenCalledWith({ name: "Northwind Ltd" }, expect.anything());
  expect(invalidate).toHaveBeenCalled();
  cleanup();
  // A manager who doesn't own the organization renames the workspace alone.
  open([{ ...scope, name: "Engineering", role: "manager" }]);
  expect(await screen.findByLabelText("Workspace name")).toBeTruthy();
  expect(screen.queryByLabelText("Organization name, for all its workspaces")).toBeNull();
});

const asReader = { ...member, userId: "reader", name: "Rae", email: "rae@example.com", role: "reader" as const };

/** Sam's row, for the owner: the role they pick, and the button that saves it. */
async function samsRole() {
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Role for Sam" });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Change role for Sam" });
  return { select, save };
}

test("the owner picks a person's role in their row, and only Change role saves it, never on the owner's own row", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  let done!: () => void;
  workspace.setRole.mockImplementation(() => new Promise((resolve) => (done = () => resolve({ changed: true }))));
  open();
  const { select, save } = await samsRole();
  expect(screen.getAllByRole("combobox", { name: /^Role for/ })).toHaveLength(1);
  expect(
    within(select)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Manager", "Member", "Read-only"]);
  expect(select.value).toBe("member");
  expect(save.disabled).toBe(true);
  // Every step of the arrow keys is a change of the selector.
  for (const role of ["reader", "member", "manager"]) await user.selectOptions(select, role);
  expect(workspace.setRole).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(save);
  expect(workspace.setRole).toHaveBeenCalledWith({ userId: "member", role: "manager" }, expect.anything());
  workspace.people.mockResolvedValue([owner, { ...member, role: "manager" }]);
  await act(async () => done());
  expect(await screen.findByText("Sam is now Workspace manager.")).toBeTruthy();
  expect(document.activeElement).toBe(select);
  expect(select.value).toBe("manager");
});

test("making someone Read-only asks first; Keep leaves the role, Make Read-only saves it, and both return the focus to the selector", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.setRole.mockResolvedValue({ changed: true });
  open();
  const { select, save } = await samsRole();
  await user.selectOptions(select, "reader");
  await user.click(save);
  let dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Make Sam Read-only?")).toBeTruthy();
  expect(
    within(dialog).getByText(
      "They lose access to agents, conversations and the Inbox, and their AI-app connections stop. Questions and approvals waiting for them go on to the people who would get them if they left.",
    ),
  ).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Keep Workspace member" }));
  expect(workspace.setRole).not.toHaveBeenCalled();
  expect(select.value).toBe("member");
  await vi.waitFor(() => expect(document.activeElement).toBe(select));
  await user.selectOptions(select, "reader");
  await user.click(save);
  dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Make Read-only" }));
  expect(workspace.setRole).toHaveBeenCalledWith({ userId: "member", role: "reader" }, expect.anything());
  expect(await screen.findByText("Sam is now Read-only.")).toBeTruthy();
  await vi.waitFor(() => expect(document.activeElement).toBe(select));
});

test("a person already Read-only shows it in their row, and the owner can give the role back", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, asReader]);
  workspace.setRole.mockResolvedValue({ changed: true });
  open();
  const select = await screen.findByRole("combobox", { name: "Role for Rae" });
  expect((select as HTMLSelectElement).value).toBe("reader");
  await user.selectOptions(select, "member");
  await user.click(screen.getByRole("button", { name: "Change role for Rae" }));
  expect(workspace.setRole).toHaveBeenCalledWith({ userId: "reader", role: "member" }, expect.anything());
});

test("a removal that fails after a role change doesn't say the person it failed for has the role", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member, { ...member, userId: "tom", name: "Tom", email: "tom@example.com" }]);
  workspace.setRole.mockResolvedValue({ changed: true });
  workspace.removePerson.mockRejectedValue(new Error("Offline"));
  open();
  const { select, save } = await samsRole();
  await user.selectOptions(select, "manager");
  await user.click(save);
  expect(await screen.findByText("Sam is now Workspace manager.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Remove access for Tom" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove access" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Could not remove access.");
  expect(screen.queryByText(/is now/)).toBeNull();
});

test("an Admin who isn't the owner changes a role; making themself Read-only asks first and says who gives it back", async () => {
  const user = userEvent.setup();
  const me = { ...member, userId: "viewer", name: "Lea", email: "lea@example.com" };
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member, me]);
  workspace.builtinTeams.mockResolvedValue({
    viewerIsAdmin: true,
    teams: (["admins", "managers", "members"] as const).map((builtin) => ({ builtin, id: null, permissions: [], people: [] })),
  });
  workspace.setRole.mockResolvedValue({ changed: true });
  // An Admin holds every permission, whatever their role.
  open([{ ...scope, name: "Engineering", role: "member", permissions: permissionsAt("manager") }]);
  const { select, save } = await samsRole();
  await user.selectOptions(select, "manager");
  // Someone else's role reads no roles of the viewer's again; their own does.
  invalidate.mockClear();
  await user.click(save);
  expect(workspace.setRole).toHaveBeenCalledWith({ userId: "member", role: "manager" }, expect.anything());
  await screen.findByText("Sam is now Workspace manager.");
  expect(invalidate).not.toHaveBeenCalled();
  const mine = screen.getByRole<HTMLSelectElement>("combobox", { name: "Role for Lea" });
  await user.selectOptions(mine, "reader");
  await user.click(screen.getByRole("button", { name: "Change role for Lea" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Make yourself Read-only?")).toBeTruthy();
  expect(within(dialog).getByText(/Only another Admin or the organization's owner can give your role back\./)).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Keep my role" })).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Make me Read-only" }));
  expect(workspace.setRole).toHaveBeenLastCalledWith({ userId: "viewer", role: "reader" }, expect.anything());
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
  workspace.builtinTeams.mockReset();
});

test("a manager who isn't an Admin can't change a role", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  open([{ ...scope, name: "Engineering", role: "manager" }]);
  await screen.findByText("Sam");
  expect(screen.queryByRole("combobox", { name: /^Role for/ })).toBeNull();
});

test("each person's teams are listed in the directory, with a text for none", async () => {
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([
    {
      ...owner,
      teams: [
        { id: "t1", name: "Finance" },
        { id: "t2", name: "Support" },
      ],
    },
    member,
  ]);
  open();
  // By each person's row: the owner's sections below the directory have rows of their own, shown before it loads.
  const row = async (email: string) => within((await screen.findAllByText(email))[0]!.closest("li")!);
  expect((await row("ada@example.com")).getByText("Finance, Support")).toBeTruthy();
  expect((await row("sam@example.com")).getByText("No team")).toBeTruthy();
});

test("a member sees the teams alone, and the page calls nothing only a manager may", async () => {
  workspace.teams.mockResolvedValue([{ id: "t1", name: "Finance", description: "", permissions: [], people: [{ userId: "member", name: "Sam" }] }]);
  open([{ ...scope, name: "Engineering", role: "member" }]);
  expect(await screen.findByRole("heading", { level: 2, name: "Teams and permissions" })).toBeTruthy();
  expect(await screen.findByText("Sam")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New team" })).toBeNull();
  expect(screen.queryByText("Pending invitations")).toBeNull();
  for (const manager of [workspace.managed, workspace.people, workspace.invitations, organization.retention]) expect(manager).not.toHaveBeenCalled();
});

/** What Sam owns here, as the counts give it: `oversees`, whether the reader may touch the private ones. */
const samOwns = (oversees: boolean, held = { runners: 0, harnesses: 0 }) => ({
  agents: { workspace: 2, private: 1, custom: 0 },
  triggers: { workspace: 3, private: 2, custom: 0 },
  workflows: { workspace: 0, private: 0, custom: 0 },
  schedules: 1,
  pages: { workspace: 0, private: 0, custom: 0 },
  waiting: { workspace: 2, private: 1, custom: 0 },
  conversations: 0,
  ...held,
  oversees,
});

test("someone without Oversee hands over what they may: the private items are told apart, stay closed, and the removal says so", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member, asReader]);
  workspace.ownedBy.mockResolvedValue(samOwns(false, { runners: 1, harnesses: 2 }));
  fake.auth.me.mockResolvedValue({ ownerId: "owner" });
  workspace.removePerson.mockResolvedValue({
    removed: true,
    left: {
      private: { agents: 1, triggers: 2, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 0, triggers: 1, workflows: 0, schedules: 0, pages: 0 },
    },
  });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(await within(dialog).findByText("What Sam owns here")).toBeTruthy();
  expect(dialog.textContent).toContain("2 agents, 3 triggers and 1 schedule.");
  expect(dialog.textContent).toContain("Sam also owns 1 private agent and 2 private triggers. They stay closed and stopped");
  expect(dialog.textContent).toContain("2 triggers use Sam’s own accounts.");
  // Their Private runner and harnesses are never handed over: they stop with their access.
  expect(dialog.textContent).toContain(
    "Sam’s 1 Private runner and 2 Private harnesses only serve Sam’s own work, so they are removed for good: the runner is unpaired and the keys deleted. They don’t come back if Sam does.",
  );
  // No private conversations, no word of them; no deleting without Oversee.
  expect(dialog.textContent).not.toContain("conversation");
  // A single choice: no radio, just who takes them.
  expect(within(dialog).queryByRole("radio")).toBeNull();
  // Read-only Rae can't take them, nor Sam.
  const to = within(dialog).getByRole("combobox", { name: "Hand them to" });
  expect([...(to as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(["Choose a person", "You (Ada) · ada@example.com"]);
  await user.selectOptions(to, "owner");
  await user.click(within(dialog).getByRole("button", { name: "Remove access" }));
  expect(workspace.removePerson.mock.calls[0]?.[0]).toEqual({ ...scope, userId: "member", items: { to: "owner" } });
  expect(
    await screen.findByText(
      /Access removed for Sam\. 1 private agent and 2 private triggers stayed with Sam, closed and stopped\. .* 1 trigger stayed with Sam\. It uses a table only managers open, so a manager must take it over\./,
    ),
  ).toBeTruthy();
});

test("someone who owns only workflows is asked about them: handed over, or the private one deleted by whoever oversees", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.ownedBy.mockResolvedValue({
    ...samOwns(true),
    agents: { workspace: 0, private: 0, custom: 0 },
    triggers: { workspace: 0, private: 0, custom: 0 },
    workflows: { workspace: 1, private: 1, custom: 0 },
    schedules: 0,
    waiting: { workspace: 0, private: 0, custom: 0 },
  });
  fake.auth.me.mockResolvedValue({ ownerId: "owner" });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(await within(dialog).findByText("What Sam owns here")).toBeTruthy();
  expect(dialog.textContent).toContain("2 workflows.");
  await user.click(within(dialog).getByRole("radio", { name: /Delete the private items/ }));
  expect(dialog.textContent).toContain("1 private workflow is deleted.");
});

test("a workflow on a list is counted with the other items on a list, and comes to the remover with its list", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.ownedBy.mockResolvedValue({ ...samOwns(true), workflows: { workspace: 0, private: 0, custom: 1 } });
  fake.auth.me.mockResolvedValue({ ownerId: "owner" });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(await within(dialog).findByText("What Sam owns here")).toBeTruthy();
  expect(dialog.textContent).toContain("1 workflow on a list");
  await user.click(within(dialog).getByRole("radio", { name: /Delete the private items/ }));
  expect(dialog.textContent).toContain("1 workflow on a list comes to you with its list.");
});

test("items on a list are counted apart: deleting the private items gives them to the remover with their lists; without Oversee they stay open to them", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  const lists = {
    agents: { workspace: 2, private: 1, custom: 1 },
    pages: { workspace: 0, private: 0, custom: 2 },
    waiting: { workspace: 2, private: 1, custom: 1 },
  };
  workspace.ownedBy.mockResolvedValue({ ...samOwns(true), ...lists });
  fake.auth.me.mockResolvedValue({ ownerId: "owner" });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  let dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(await within(dialog).findByText("What Sam owns here")).toBeTruthy();
  expect(dialog.textContent).toContain(
    "4 agents, 5 triggers, 1 schedule and 2 pages. Including 1 private agent, 2 private triggers, 1 agent on a list and 2 pages on a list.",
  );
  expect(dialog.textContent).toContain("Items on a list keep their list.");
  await user.click(within(dialog).getByRole("radio", { name: /Delete the private items/ }));
  // Only the Private ones are deleted; the Custom ones come with their lists, and the trigger among them that waits for an account waits for the remover's.
  expect(dialog.textContent).toContain(
    "1 private agent and 2 private triggers are deleted. You take the other items. This can’t be undone. 1 agent on a list and 2 pages on a list come to you with their lists.",
  );
  expect(dialog.textContent).toContain("3 triggers use Sam’s own accounts. They wait until you connect yours.");
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  cleanup();
  workspace.ownedBy.mockResolvedValue({ ...samOwns(false), ...lists });
  workspace.removePerson.mockResolvedValue({
    removed: true,
    left: {
      private: { agents: 1, triggers: 2, pages: 0, workflows: 0 },
      custom: { agents: 1, triggers: 0, pages: 2, workflows: 0 },
      restricted: { agents: 0, triggers: 0, workflows: 0, schedules: 0, pages: 0 },
    },
  });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Sam" }));
  dialog = screen.getByRole("dialog", { name: "Remove Sam’s workspace access?" });
  expect(
    await within(dialog).findByText(
      "Sam also owns 1 agent on a list and 2 pages on a list. They stay open to their lists, and the organization’s owner manages them",
      { exact: false },
    ),
  ).toBeTruthy();
  await user.selectOptions(within(dialog).getByRole("combobox", { name: "Hand them to" }), "owner");
  await user.click(within(dialog).getByRole("button", { name: "Remove access" }));
  expect(await screen.findByText(/1 agent on a list and 2 pages on a list stayed with Sam, open to their lists\./)).toBeTruthy();
});

test("removing themselves, a manager who oversees only hands over: deleting would give the rest to them; each person is told apart by their email", async () => {
  const user = userEvent.setup();
  const mia = { ...member, userId: "mia", name: "Mia", email: "mia@example.com", role: "manager" as const };
  const otherSam = { ...member, userId: "sam2", email: "sam.b@example.com" };
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member, otherSam, mia]);
  workspace.ownedBy.mockResolvedValue(samOwns(true));
  fake.auth.me.mockResolvedValue({ ownerId: "mia" });
  open();
  await user.click(await screen.findByRole("button", { name: "Remove access for Mia" }));
  const dialog = screen.getByRole("dialog");
  expect(await within(dialog).findByText("What Mia owns here")).toBeTruthy();
  expect(within(dialog).queryByRole("radio")).toBeNull();
  const to = within(dialog).getByRole("combobox", { name: "Hand them to" });
  expect([...(to as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
    "Choose a person",
    "Ada · ada@example.com",
    "Sam · sam@example.com",
    "Sam · sam.b@example.com",
  ]);
});

test("made Read-only, what they own is asked about too: whoever oversees may delete the private items, which can't be undone", async () => {
  const user = userEvent.setup();
  workspace.managed.mockResolvedValue([managedScope]);
  workspace.people.mockResolvedValue([owner, member]);
  workspace.ownedBy.mockResolvedValue(samOwns(true, { runners: 1, harnesses: 0 }));
  fake.auth.me.mockResolvedValue({ ownerId: "owner" });
  workspace.setRole.mockResolvedValue({
    changed: true,
    left: {
      private: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 0, triggers: 0, workflows: 0, schedules: 0, pages: 0 },
    },
  });
  open();
  const { select, save } = await samsRole();
  await user.selectOptions(select, "reader");
  await user.click(save);
  const dialog = screen.getByRole("dialog");
  expect(await within(dialog).findByText("What Sam owns here")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Choose who takes the items" })).toBeTruthy();
  await user.click(within(dialog).getByRole("radio", { name: /Delete the private items/ }));
  expect(dialog.textContent).toContain("1 private agent and 2 private triggers are deleted. You take the other items. This can’t be undone.");
  // The private trigger that waited goes with them: only the others are told, and the remover takes them.
  expect(dialog.textContent).toContain("2 triggers use Sam’s own accounts. They wait until you connect yours.");
  // Made Read-only, their Private runner is kept, paused: a role change is often undone.
  expect(dialog.textContent).toContain("Sam’s 1 Private runner serves only their own work: it is kept and paused until Sam works here again.");
  await user.click(within(dialog).getByRole("button", { name: "Make Read-only" }));
  expect(workspace.setRole).toHaveBeenCalledWith({ userId: "member", role: "reader", items: { deletePrivate: true } }, expect.anything());
  expect(await screen.findByText("Sam is now Read-only.")).toBeTruthy();
});
