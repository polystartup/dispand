// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const invalidate = vi.fn();
const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ invalidate }),
  useNavigate: () => navigate,
}));
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { DeleteWorkspace } = await import("./DeleteWorkspace.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const spaces = [
  { workspaceId: "w", name: "Engineering" },
  { workspaceId: "w_ops", name: "Ops" },
];

function open(workspaces = spaces, after?: typeof spaces) {
  // Read again once a deletion commits: without the deleted workspace, whose row (and dialog) then goes.
  fake.organization.directory.mockResolvedValueOnce({ workspaces, people: [] }).mockResolvedValue({ workspaces: after ?? workspaces, people: [] });
  render(
    <WorkspaceScope workspaces={[{ workspaceId: "w", organizationId: "o", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DeleteWorkspace />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
}

test("an install that doesn't offer it shows nothing", async () => {
  fake.organization.workspaceDeletion.mockResolvedValue({ offered: false });
  open();
  await vi.waitFor(() => expect(fake.organization.workspaceDeletion).toHaveBeenCalled());
  expect(screen.queryByRole("heading", { name: "Delete workspace" })).toBeNull();
  expect(fake.organization.directory).not.toHaveBeenCalled();
});

test("the owner deletes a workspace once its name is typed, and is told; the server's refusal shows in the dialog", async () => {
  fake.organization.workspaceDeletion.mockResolvedValue({ offered: true });
  fake.organization.deleteWorkspace
    .mockRejectedValueOnce(Object.assign(new Error("Type the workspace's name exactly as it is to delete it."), { code: "BAD_REQUEST" }))
    .mockResolvedValue({ deleted: true });
  open(spaces, [spaces[0]!]);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Delete Ops" }));
  const dialog = screen.getByRole("dialog", { name: "Delete Ops?" });
  expect(within(dialog).getByText(/can't be undone/)).toBeTruthy();
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Delete" });
  expect(confirm.disabled).toBe(true);
  await user.type(within(dialog).getByLabelText("Type Ops to confirm"), "Op");
  expect(confirm.disabled).toBe(true);
  await user.type(within(dialog).getByLabelText("Type Ops to confirm"), "s");
  await user.click(confirm);
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Type the workspace's name exactly as it is to delete it.");
  await user.click(confirm);
  expect(fake.organization.deleteWorkspace).toHaveBeenLastCalledWith({ workspaceId: "w_ops", name: "Ops" }, expect.anything());
  expect(await screen.findByText("Ops was deleted.")).toBeTruthy();
  expect(invalidate).toHaveBeenCalled();
  // Another tab's workspace: this one stays where it is.
  expect(navigate).not.toHaveBeenCalled();
});

test("deleting the tab's own workspace moves the tab to another one", async () => {
  fake.organization.workspaceDeletion.mockResolvedValue({ offered: true });
  fake.organization.deleteWorkspace.mockResolvedValue({ deleted: true });
  open(spaces, [spaces[1]!]);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Delete Engineering" }));
  await user.type(screen.getByLabelText("Type Engineering to confirm"), "Engineering");
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/", search: { w: "w_ops" } }));
});

test("an organization with one workspace keeps it: no Delete", async () => {
  fake.organization.workspaceDeletion.mockResolvedValue({ offered: true });
  open([spaces[0]!]);
  expect(await screen.findByText("An organization keeps at least one workspace.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
});
