// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Outputs = import("../../test/fake-api.ts").Outputs;
const { OrganizationPeople } = await import("./OrganizationPeople.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const directory: Outputs["organization"]["directory"] = {
  workspaces: [
    { workspaceId: "eng", name: "Engineering" },
    { workspaceId: "ops", name: "Operations" },
  ],
  people: [
    { userId: "ada", name: "Ada", email: "ada@example.com", role: "owner", elsewhere: false, workspaces: [] },
    { userId: "pat", name: "Pat", email: "pat@example.com", role: "member", elsewhere: false, workspaces: [{ workspaceId: "eng", role: "manager" }] },
    // Restored: in the organization, no workspace role yet.
    { userId: "sam", name: "Sam", email: "sam@example.com", role: "member", elsewhere: false, workspaces: [] },
  ],
};

const transferred = vi.fn();
const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <OrganizationPeople retentionDays={90} onTransferred={transferred} />
    </QueryClientProvider>,
  );

test("every member shows with their workspace roles, someone with none included, and the owner can't be changed", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  mount();
  const sam = (await screen.findByText("Sam")).closest("li")!;
  expect(sam.textContent).toContain("No role in any workspace yet.");
  const pat = screen.getByText("Pat").closest("li")!;
  expect(within(pat).getByText("Engineering · Workspace manager")).toBeTruthy();
  const ada = screen.getByText("Ada").closest("li")!;
  expect(ada.textContent).toContain("Has every right in every workspace.");
  expect(within(ada).queryByRole("button")).toBeNull();
});

test("the owner gives a restored person a role in a workspace, takes one away, and deletes after a confirmation", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  fake.organization.assign.mockResolvedValue({ assigned: true });
  fake.organization.unassign.mockResolvedValue({ removed: true });
  fake.organization.archiveMember.mockResolvedValue({ archived: true });
  mount();
  const user = userEvent.setup();
  await screen.findByText("Sam");
  await user.selectOptions(screen.getByLabelText("Workspace for Sam"), "ops");
  await user.selectOptions(screen.getByLabelText("Role for Sam"), "manager");
  const add = screen.getByRole("button", { name: "Add to workspace: Sam" });
  // A person who says the button's visible label can reach it: the label starts its accessible name.
  expect(add.getAttribute("aria-label")?.startsWith(add.textContent)).toBe(true);
  await user.click(add);
  expect(fake.organization.assign.mock.calls[0]![0]).toEqual({ userId: "sam", workspaceId: "ops", role: "manager" });
  expect(await screen.findByText("Sam added to Operations.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Remove Pat from Engineering" }));
  // Taking a role away asks first, as removing the person does.
  const take = screen.getByRole("dialog", { name: "Remove Pat from Engineering?" });
  await user.click(within(take).getByRole("button", { name: "Remove" }));
  expect(fake.organization.unassign.mock.calls[0]![0]).toEqual({ userId: "pat", workspaceId: "eng" });
  expect(await screen.findByText("Pat removed from Engineering.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete Sam from the organization" }));
  const dialog = screen.getByRole("dialog", { name: "Delete Sam?" });
  expect(within(dialog).getByText(/after 90 days/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect(fake.organization.archiveMember.mock.calls[0]![0]).toEqual({ userId: "sam" });
  expect(await screen.findByText("Sam deleted.")).toBeTruthy();
});

test("the owner removes a person from the organization without deleting them, after a confirmation", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  fake.organization.removeMember.mockResolvedValue({ removed: true });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Remove from organization: Pat" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Pat from the organization?" });
  expect(fake.organization.removeMember).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Remove from organization" }));
  expect(fake.organization.removeMember.mock.calls[0]![0]).toEqual({ userId: "pat" });
  expect(fake.organization.archiveMember).not.toHaveBeenCalled();
  expect(await screen.findByText("Pat removed from the organization.")).toBe(document.activeElement);
});

test("handing ownership over says what the owner keeps, and tells the page once done", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  fake.organization.transferOwnership.mockResolvedValue({ transferred: true });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Make owner: Pat" }));
  const dialog = screen.getByRole("dialog", { name: "Make Pat the owner?" });
  expect(within(dialog).getByText(/you lose access to all of them until Pat gives you one/)).toBeTruthy();
  expect(within(dialog).getByText(/Pat \(pat@example\.com\) gets every right/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Make owner" }));
  expect(fake.organization.transferOwnership.mock.calls[0]![0]).toEqual({ userId: "pat" });
  await waitFor(() => expect(transferred).toHaveBeenCalledWith("Pat", true, {}));
});

test("a transfer that leaves the owner a role in a workspace doesn't say they have none", async () => {
  const keeps = {
    ...directory,
    people: directory.people.map((p) => (p.role === "owner" ? { ...p, workspaces: [{ workspaceId: "ops", role: "member" as const }] } : p)),
  };
  fake.organization.directory.mockResolvedValue(keeps);
  fake.organization.transferOwnership.mockResolvedValue({ transferred: true });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Make owner: Pat" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Make owner" }));
  await waitFor(() => expect(transferred).toHaveBeenCalledWith("Pat", false, { ops: "member" }));
});

test("a transfer that ends after the page was left still tells it, so it reads its rights again", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  let done!: () => void;
  fake.organization.transferOwnership.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = () => resolve({ transferred: true });
      }),
  );
  const { unmount } = mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Make owner: Pat" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Make owner" }));
  await waitFor(() => expect(fake.organization.transferOwnership).toHaveBeenCalled());
  unmount();
  done();
  await waitFor(() => expect(transferred).toHaveBeenCalledWith("Pat", true, {}));
});

test("an owner with roles of their own keeps only those", async () => {
  const [ada, ...others] = directory.people;
  const roles = directory.workspaces.map(({ workspaceId }) => ({ workspaceId, role: "member" as const }));
  fake.organization.directory.mockResolvedValue({ ...directory, people: [{ ...ada!, workspaces: roles }, ...others] });
  mount();
  await userEvent.setup().click(await screen.findByRole("button", { name: "Make owner: Sam" }));
  expect(within(screen.getByRole("dialog")).getByText(/You keep only your roles in Engineering and Operations\./)).toBeTruthy();
});

test("a refusal says why", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  fake.organization.archiveMember.mockRejectedValue(new Error("This person belongs to another organization too."));
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Delete Pat from the organization" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This person belongs to another organization too.");
});

const owned: Outputs["organization"]["ownedBy"] = {
  agents: { workspace: 2, private: 1, custom: 0 },
  triggers: { workspace: 3, private: 2, custom: 0 },
  workflows: { workspace: 0, private: 0, custom: 0 },
  schedules: 1,
  pages: { workspace: 0, private: 0, custom: 0 },
  waiting: { workspace: 1, private: 1, custom: 0 },
  conversations: 4,
  runners: 0,
  harnesses: 0,
  workspaces: 2,
  oversees: true,
};

test("removed from the organization, what they own goes to the person chosen: nobody is chosen first, and the removal says what stayed", async () => {
  fake.organization.directory.mockResolvedValue({
    ...directory,
    people: [
      directory.people[0]!,
      {
        ...directory.people[1]!,
        workspaces: [
          { workspaceId: "eng", role: "manager" },
          { workspaceId: "ops", role: "member" },
        ],
      },
      { ...directory.people[2]!, workspaces: [{ workspaceId: "eng", role: "member" }] },
    ],
  });
  fake.organization.ownedBy.mockResolvedValue(owned);
  fake.organization.removeMember.mockResolvedValue({
    removed: true,
    left: {
      private: { agents: 0, triggers: 1, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 0, triggers: 0, workflows: 0, schedules: 0, pages: 0 },
    },
  });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Remove from organization: Pat" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Pat from the organization?" });
  expect(await within(dialog).findByText("What Pat owns in 2 workspaces")).toBeTruthy();
  expect(dialog.textContent).toContain("3 agents, 5 triggers and 1 schedule. Including 1 private agent and 2 private triggers.");
  expect(dialog.textContent).toContain("2 triggers use Pat’s own accounts.");
  expect(dialog.textContent).toContain("Pat’s 4 private conversations stop and stay closed.");
  // Sam has no role in Operations: only the owner may take them.
  const to = within(dialog).getByRole("combobox", { name: "Hand them to" });
  expect([...(to as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(["Choose a person", "You (Ada) · ada@example.com"]);
  await user.click(within(dialog).getByRole("button", { name: "Choose who takes the items" }));
  expect(fake.organization.removeMember).not.toHaveBeenCalled();
  // Deleting the private items: what is left after it waits for an account.
  await user.click(within(dialog).getByRole("radio", { name: /Delete the private items/ }));
  expect(dialog.textContent).toContain("1 trigger uses Pat’s own accounts.");
  await user.click(within(dialog).getByRole("radio", { name: /Hand them to/ }));
  await user.selectOptions(within(dialog).getByRole("combobox", { name: "Hand them to" }), "ada");
  await user.click(within(dialog).getByRole("button", { name: "Remove from organization" }));
  expect(fake.organization.removeMember.mock.calls[0]![0]).toEqual({ userId: "pat", items: { to: "ada" } });
  expect(await screen.findByText(/Pat removed from the organization\. 1 private trigger stayed with Pat, closed and stopped\./)).toBeTruthy();
});

test("the counts not read, the removal still goes, asking nothing of what they own", async () => {
  fake.organization.directory.mockResolvedValue(directory);
  fake.organization.ownedBy.mockRejectedValue(new Error("down"));
  fake.organization.removeMember.mockResolvedValue({ removed: true });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Remove from organization: Pat" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Pat from the organization?" });
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  expect(dialog.textContent).toContain("Couldn’t load what Pat owns.");
  // Their Private runners and harnesses end with the removal, counted or not.
  expect(dialog.textContent).toContain("their Private runners and harnesses end for good");
  await user.click(within(dialog).getByRole("button", { name: "Remove from organization" }));
  expect(fake.organization.removeMember.mock.calls[0]![0]).toEqual({ userId: "pat" });
});
