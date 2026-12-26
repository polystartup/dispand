// @vitest-environment jsdom
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { WorkspaceInvitations } = await import("./WorkspaceInvitations.tsx");
const { workspace } = fake;
const scope = { organizationId: "org", workspaceId: "engineering" };
const token = "opaque-invitation-secret";
const pending = { id: "inv", email: "sam@example.com", role: "manager" as const, expiresAt: new Date(Date.now() + 86_400_000) };

function open() {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceInvitations scope={scope} names={{ workspaceName: "Engineering", organizationName: "Northwind" }} />
    </QueryClientProvider>,
  );
  return client;
}

// An install that sends no invitation e-mail, unless a test says otherwise.
beforeEach(() => {
  workspace.invitationEmail.mockResolvedValue({ offered: false });
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.resetAllMocks();
});

test("creates a scoped handoff link and discards the secret when the dialog closes", async () => {
  const user = userEvent.setup();
  workspace.invitations.mockResolvedValue([]);
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([pending]);
    return { id: pending.id, token, expiresAt: pending.expiresAt, emailed: "off" };
  });
  const client = open();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/Engineering in Northwind/)).toBeTruthy();
  await user.type(within(dialog).getByLabelText("Email address"), pending.email);
  // One fieldset, three roles, each with its line.
  const roles = within(dialog).getByRole("group", { name: "Role" });
  expect(
    within(roles)
      .getAllByRole("radio")
      .map((r) => r.getAttribute("value")),
  ).toEqual(["manager", "member", "reader"]);
  expect(within(roles).getByRole("radio", { name: /Read-only.*Can read tables, their files and pages/ })).toBeTruthy();
  await user.click(within(roles).getByRole("radio", { name: /Manager/ }));
  await user.click(within(dialog).getByRole("button", { name: "Create link" }));
  const link = await screen.findByRole<HTMLInputElement>("textbox", { name: "Invitation link" });
  expect(link.value).toBe(window.location.origin + "/invitation#" + token);
  expect(workspace.invite.mock.calls[0]?.[0]).toEqual({ ...scope, email: pending.email, role: "manager" });
  await user.click(within(dialog).getByRole("button", { name: "Copy link" }));
  expect(await navigator.clipboard.readText()).toBe(link.value);
  await user.click(within(dialog).getByRole("button", { name: "Done" }));
  expect(screen.queryByDisplayValue(link.value)).toBeNull();
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain(token);
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ),
  ).not.toContain(token);
});

test("revokes a pending invitation and refreshes the visible list", async () => {
  workspace.invitations.mockResolvedValue([pending]);
  workspace.revokeInvitation.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([]);
    return { revoked: true };
  });
  open();
  await userEvent.click(await screen.findByRole("button", { name: "Revoke invitation for sam@example.com" }));
  expect(await screen.findByText("No pending invitations.")).toBeTruthy();
  expect(workspace.revokeInvitation.mock.calls[0]?.[0]).toEqual({ ...scope, id: pending.id });
});

test("a revocation that fails reads the pending list again", async () => {
  workspace.invitations.mockResolvedValue([pending]);
  workspace.revokeInvitation.mockImplementation(async () => {
    // Gone already: revoked from another tab.
    workspace.invitations.mockResolvedValue([]);
    throw new Error("Gone");
  });
  open();
  await userEvent.click(await screen.findByRole("button", { name: "Revoke invitation for sam@example.com" }));
  // Well before the list's own five-second poll.
  expect(await screen.findByText("No pending invitations.", {}, { timeout: 1000 })).toBeTruthy();
  expect(screen.getByRole("alert")).toBeTruthy();
});

test("a directory access error clears the pending list and creation controls", async () => {
  workspace.invitations.mockResolvedValue([pending]);
  const client = open();
  expect(await screen.findByText(pending.email)).toBeTruthy();
  workspace.invitations.mockRejectedValue(Object.assign(new Error("Denied"), { code: "FORBIDDEN" }));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText(pending.email)).toBeNull();
  expect(screen.queryByRole("button", { name: "Invite person" })).toBeNull();
});

test("a successful creation keeps its link when refreshing the pending list fails", async () => {
  workspace.invitations.mockResolvedValue([]);
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockRejectedValue(new Error("Temporarily offline"));
    return { id: pending.id, token, expiresAt: pending.expiresAt, emailed: "off" };
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  await user.type(screen.getByLabelText("Email address"), pending.email);
  await user.click(screen.getByRole("button", { name: "Create link" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Invitation link")).value).toContain("#" + token);
});

test("a link shown once stays through a network loss, which hides only the list", async () => {
  workspace.invitations.mockResolvedValue([]);
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([pending]);
    return { id: pending.id, token, expiresAt: pending.expiresAt, emailed: "off" };
  });
  const client = open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  await user.type(screen.getByLabelText("Email address"), pending.email);
  await user.click(screen.getByRole("button", { name: "Create link" }));
  const link = await screen.findByLabelText<HTMLInputElement>("Invitation link");
  expect(await screen.findByText(pending.email)).toBeTruthy();
  onlineManager.setOnline(false);
  // The list's next poll, paused offline.
  act(() => void client.invalidateQueries());
  expect(await screen.findByText("Could not load invitations.")).toBeTruthy();
  expect(screen.queryByText(pending.email)).toBeNull();
  expect(screen.getByLabelText("Invitation link")).toBe(link);
  act(() => onlineManager.setOnline(true));
  expect(await screen.findByText(pending.email)).toBeTruthy();
  expect(screen.getByLabelText("Invitation link")).toBe(link);
  expect(link.value).toContain("#" + token);
});

test("replacing a link immediately updates the revocation target while the list refreshes", async () => {
  workspace.invitations.mockResolvedValue([{ ...pending, id: "previous" }]);
  let finish!: (list: (typeof pending)[]) => void;
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockImplementation(
      () =>
        new Promise<(typeof pending)[]>((resolve) => {
          finish = resolve;
        }),
    );
    return { id: pending.id, token, expiresAt: pending.expiresAt, emailed: "off" };
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  await user.type(screen.getByLabelText("Email address"), pending.email);
  await user.click(screen.getByRole("button", { name: "Create link" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Invitation link")).value).toContain("#" + token);
  await user.click(screen.getByRole("button", { name: "Done" }));
  await user.click(screen.getByRole("button", { name: "Revoke invitation for sam@example.com" }));
  expect(workspace.revokeInvitation.mock.calls[0]?.[0]).toEqual({ ...scope, id: pending.id });
  await act(async () => finish([]));
});

test("the organization's owner picks several workspaces, a role in each, with this one preselected", async () => {
  const user = userEvent.setup();
  workspace.invitations.mockResolvedValue([]);
  fake.organization.invite.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([{ ...pending, role: "member" }]);
    return {
      token,
      expiresAt: pending.expiresAt,
      invitations: [
        { id: pending.id, workspaceId: "engineering" },
        { id: "inv_finance", workspaceId: "finance" },
      ],
      emailed: "off",
    };
  });
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceInvitations
        scope={scope}
        names={{ workspaceName: "Engineering", organizationName: "Northwind" }}
        choices={[
          { workspaceId: "engineering", name: "Engineering" },
          { workspaceId: "finance", name: "Finance" },
          { workspaceId: "ops", name: "Ops" },
        ]}
      />
    </QueryClientProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/workspaces of Northwind/)).toBeTruthy();
  expect(within(dialog).queryByRole("combobox", { name: "Workspace role" })).toBeNull();
  await user.type(within(dialog).getByLabelText("Email address"), pending.email);
  expect(within(dialog).getByRole<HTMLSelectElement>("combobox", { name: "Engineering" }).value).toBe("member");
  expect(within(dialog).getByRole<HTMLSelectElement>("combobox", { name: "Ops" }).value).toBe("");
  // None picked: nothing to create.
  await user.selectOptions(within(dialog).getByRole("combobox", { name: "Engineering" }), "");
  expect(within(dialog).getByText("Choose a role in at least one workspace.")).toBeTruthy();
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Create link" }).disabled).toBe(true);
  await user.selectOptions(within(dialog).getByRole("combobox", { name: "Engineering" }), "member");
  await user.selectOptions(within(dialog).getByRole("combobox", { name: "Finance" }), "manager");
  await user.click(within(dialog).getByRole("button", { name: "Create link" }));
  const link = await screen.findByRole<HTMLInputElement>("textbox", { name: "Invitation link" });
  expect(link.value).toBe(window.location.origin + "/invitation#" + token);
  expect(fake.organization.invite.mock.calls[0]?.[0]).toEqual({
    email: pending.email,
    workspaces: [
      { workspaceId: "engineering", role: "member" },
      { workspaceId: "finance", role: "manager" },
    ],
  });
  expect(workspace.invite).not.toHaveBeenCalled();
});

test("an invitation to other workspaces only keeps its link, though this workspace's list doesn't show it", async () => {
  const user = userEvent.setup();
  workspace.invitations.mockResolvedValue([]);
  fake.organization.invite.mockResolvedValue({
    token,
    expiresAt: pending.expiresAt,
    invitations: [{ id: "inv_finance", workspaceId: "finance" }],
    emailed: "off",
  });
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkspaceInvitations
        scope={scope}
        names={{ workspaceName: "Engineering", organizationName: "Northwind" }}
        choices={[
          { workspaceId: "engineering", name: "Engineering" },
          { workspaceId: "finance", name: "Finance" },
        ]}
      />
    </QueryClientProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  await user.type(screen.getByLabelText("Email address"), pending.email);
  await user.selectOptions(screen.getByRole("combobox", { name: "Engineering" }), "");
  await user.selectOptions(screen.getByRole("combobox", { name: "Finance" }), "member");
  await user.click(screen.getByRole("button", { name: "Create link" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Invitation link")).value).toContain("#" + token);
  expect(screen.queryByText("This invitation is no longer pending.")).toBeNull();
});

test("invites a person as Read-only", async () => {
  const user = userEvent.setup();
  workspace.invitations.mockResolvedValue([]);
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([{ ...pending, id: "inv2", email: "kim@example.com", role: "reader" as const }]);
    return { id: "inv2", token, expiresAt: pending.expiresAt, emailed: "off" };
  });
  open();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  const dialog = screen.getByRole("dialog");
  await user.type(within(dialog).getByLabelText("Email address"), "kim@example.com");
  await user.click(within(dialog).getByRole("radio", { name: /Read-only/ }));
  await user.click(within(dialog).getByRole("button", { name: "Create link" }));
  await screen.findByRole("textbox", { name: "Invitation link" });
  expect(workspace.invite.mock.calls[0]?.[0]).toEqual({ ...scope, email: "kim@example.com", role: "reader" });
});

const handoff =
  "Verify that you’re speaking to sam@example.com, then give them this link directly. Anyone holding it can use it to register a new account if the invitation allows that.";
test.each([
  ["sent", "Invitation sent to sam@example.com. It works for 7 days.", "You can also give them this link yourself."],
  ["failed", undefined, "The invitation is ready, but the e-mail didn't go. Give them this link yourself."],
  ["limited", undefined, "Today's limit on invitation e-mails is reached, so no e-mail went. Give them this link yourself."],
  ["off", undefined, undefined],
] as const)("the dialog says how the e-mail went (%s) and always keeps the link", async (emailed, announced, lead) => {
  const mails = emailed !== "off";
  workspace.invitationEmail.mockResolvedValue({ offered: mails });
  workspace.invitations.mockResolvedValue([]);
  workspace.invite.mockImplementation(async () => {
    workspace.invitations.mockResolvedValue([pending]);
    return { id: pending.id, token, expiresAt: pending.expiresAt, emailed };
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Invite person" }));
  const dialog = screen.getByRole("dialog");
  // There before it speaks: a live region added with its words already in it may go unread.
  const [live] = within(dialog).getAllByRole("status");
  expect(live!.textContent).toBe("");
  await user.type(within(dialog).getByLabelText("Email address"), pending.email);
  // Before it is made, an install that e-mails says where the link goes.
  const before = "Dispand e-mails the link to this address as soon as you create it: check the address first.";
  expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent!.endsWith(before)).toBe(mails);
  await user.click(within(dialog).getByRole("button", { name: mails ? "Create and send link" : "Create link" }));
  expect((await within(dialog).findByLabelText<HTMLInputElement>("Invitation link")).value).toContain("#" + token);
  expect(live!.isConnected).toBe(true);
  expect(live!.textContent).toBe(announced ?? "");
  expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe(lead ? `${lead} ${handoff}` : handoff);
});

test("the Invite button waits until it is known whether the link goes by e-mail, and asks again after a failure", async () => {
  workspace.invitations.mockResolvedValue([]);
  workspace.invitationEmail.mockReset().mockRejectedValueOnce(new Error("Temporarily offline")).mockResolvedValue({ offered: true });
  open();
  const invite = await screen.findByRole<HTMLButtonElement>("button", { name: "Invite person" });
  expect(invite.disabled).toBe(true);
  await vi.waitFor(() => expect(invite.disabled).toBe(false), { timeout: 7000 });
  expect(workspace.invitationEmail).toHaveBeenCalledTimes(2);
}, 10_000);
