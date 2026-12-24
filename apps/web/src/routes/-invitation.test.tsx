// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../lib/i18n.ts";

const auth = vi.hoisted(() => ({ signIn: vi.fn(), signInWithCode: vi.fn(), signOut: vi.fn(), goTo: vi.fn(), authErrorMessage: () => "Sign-in failed" }));
vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const rpc = fake.workspace;
vi.mock("../lib/auth-call.ts", async (original) => ({ ...(await original<typeof import("../lib/auth-call.ts")>()), ...auth }));
const { AuthCallError } = await import("../lib/auth-call.ts");
const { ProviderReturn, Recipient } = await import("./-invitation.tsx");
const token = "q".repeat(43);
const summary = {
  role: "manager" as const,
  expiresAt: new Date(Date.now() + 86_400_000),
  inviterName: "Ada",
  workspaceId: "ws_private",
  organizationId: "org_private",
  workspaceName: "Engineering",
  organizationName: "Northwind",
  workspaces: [{ workspaceId: "ws_private", workspaceName: "Engineering", role: "manager" as const, currentRole: null }],
  deleted: [],
};
const joined = { organizationId: "org_private", workspaceId: "ws_private", workspaces: [{ workspaceId: "ws_private", role: "manager" as const }], deleted: [] };
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
beforeEach(() => {
  auth.signIn.mockResolvedValue({ needsCode: false });
  rpc.acceptInvitation.mockResolvedValue(joined);
  rpc.registerInvitation.mockResolvedValue(joined);
});

async function submit(name: string) {
  const button = screen.getByRole<HTMLButtonElement>("button", { name });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

const providers = [{ id: "oidc", name: "Acme ID" }];
type Props = React.ComponentProps<typeof Recipient>;

function mount(email: string | null, enrollsAccounts = true, more: Partial<Props> = {}) {
  const refresh = vi.fn();
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient()}>
        <Recipient email={email} token={token} enrollsAccounts={enrollsAccounts} refresh={refresh} {...more} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return refresh;
}

test("the signed-in recipient reviews the scope and explicitly accepts", async () => {
  rpc.invitation.mockResolvedValue(summary);
  mount("pat@example.test");
  expect(await screen.findByText("Engineering")).toBeTruthy();
  expect(screen.getByText("Northwind")).toBeTruthy();
  expect(screen.getByText("Manager")).toBeTruthy();
  expect(screen.getByText("Ada")).toBeTruthy();
  expect(rpc.acceptInvitation).not.toHaveBeenCalled();
  await submit("Accept invitation");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(rpc.acceptInvitation).toHaveBeenCalledWith({ token });
});

test("a different signed-in account can switch accounts without seeing invitation details", async () => {
  rpc.invitation.mockRejectedValue(new Error("Invitation unavailable"));
  const refresh = mount("other@example.test");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Accept invitation")).toBeNull();
  fireEvent.click(screen.getByText("Switch account"));
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(auth.signOut).toHaveBeenCalled();
});

test("a new recipient previews the invitation before setting a password", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  mount(null);
  fireEvent.click(screen.getByText("Create an account"));
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
  await submit("Review invitation");
  expect(await screen.findByText("Engineering")).toBeTruthy();
  expect(rpc.registerInvitation).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new-password" } });
  await submit("Create account and accept");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(rpc.registerInvitation).toHaveBeenCalledWith({ token, name: "New", email: "new@example.test", password: "new-password" });
  expect(auth.signIn).toHaveBeenCalledWith("new@example.test", "new-password");
});

test("signing in from an invitation returns to the recipient's preview", async () => {
  const refresh = mount(null);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "pat@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password" } });
  await submit("Sign in");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(rpc.acceptInvitation).not.toHaveBeenCalled();
});

test("a code step left too long keeps the email and the pending invitation: the password, then a code, still open it", async () => {
  const refresh = mount(null);
  auth.signIn.mockResolvedValue({ needsCode: true });
  auth.signInWithCode.mockRejectedValueOnce(new AuthCallError(401, "INVALID_TWO_FACTOR_COOKIE")).mockResolvedValueOnce(undefined);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "pat@example.test" } });
  for (const last of [false, true]) {
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "password" } });
    await submit("Sign in");
    fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "123456" } });
    await submit("Sign in");
    if (last) continue;
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in took too long. Enter your password again.");
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    expect(refresh).not.toHaveBeenCalled();
  }
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(auth.signIn.mock.calls.map(([email]) => email)).toEqual(["pat@example.test", "pat@example.test"]);
});

test("registration that succeeds before sign-in fails allows signing in again without reclaiming the link", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  auth.signIn.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ needsCode: false });
  mount(null);
  fireEvent.click(screen.getByText("Create an account"));
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
  await submit("Review invitation");
  await screen.findByText("Engineering");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new-password" } });
  await submit("Create account and accept");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Email").value).toBe("new@example.test");
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new-password" } });
  await submit("Sign in");
  expect(await screen.findByText(/open job links/)).toBeTruthy();
  expect(rpc.registerInvitation).toHaveBeenCalledTimes(1);
  expect(auth.signIn).toHaveBeenCalledTimes(2);
});

test("where the server makes no accounts, a signed-out recipient is offered sign-in only", () => {
  mount(null, false);
  expect(screen.getByLabelText("Password")).toBeTruthy();
  expect(screen.queryByText("Create an account")).toBeNull();
});

test("an invitation to several workspaces lists each with its role, the role already held, and those deleted since", async () => {
  rpc.invitation.mockResolvedValue({
    ...summary,
    workspaces: [
      { workspaceId: "ws_private", workspaceName: "Engineering", role: "manager", currentRole: null },
      { workspaceId: "ws_finance", workspaceName: "Finance", role: "member", currentRole: "manager" },
    ],
    deleted: [{ workspaceId: "ws_ops", workspaceName: "Ops", role: "member" }],
  });
  // Finance is withdrawn between the review and the acceptance: Engineering alone is joined.
  rpc.acceptInvitation.mockResolvedValue(joined);
  mount("pat@example.test");
  const items = await screen.findAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual(["Engineering · Manager", "Finance · MemberYou already have the Manager role here and keep it."]);
  // Not one workspace on its own, as for an invitation to one.
  expect(screen.queryByText("Workspace role")).toBeNull();
  expect(screen.getByText("Deleted since the invitation was made, so not part of it: Ops")).toBeTruthy();
  await submit("Accept invitation");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(screen.getByText("Not joined, no longer part of the invitation: Finance")).toBeTruthy();
});

test("an invitation to one workspace the person already has a role in says that role stays", async () => {
  rpc.invitation.mockResolvedValue({ ...summary, workspaces: [{ ...summary.workspaces[0]!, currentRole: "member" }] });
  mount("pat@example.test");
  expect(await screen.findByText("You already have the Member role here and keep it.")).toBeTruthy();
  expect(screen.getByText("Engineering")).toBeTruthy();
});

const confirmed = { token, email: "new@example.test", provider: "oidc" as const, confirmed: true, name: "New at Acme" };

async function toForm() {
  fireEvent.click(screen.getByText("Create an account"));
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
  await submit("Review invitation");
  await screen.findByText("Engineering");
}

test("below the new account's form, each provider the install offers takes the browser to it for this invitation", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  rpc.invitationProvider.mockResolvedValue({ url: "https://id.example.com/authorize?x=1" });
  mount(null, true, { providers });
  await toForm();
  await submit("Continue with Acme ID");
  await vi.waitFor(() => expect(auth.goTo).toHaveBeenCalledWith("https://id.example.com/authorize?x=1"));
  expect(rpc.invitationProvider).toHaveBeenCalledWith({ token, email: "new@example.test", provider: "oidc" });
  expect(rpc.registerInvitation).not.toHaveBeenCalled();
});

test("no provider is offered where the install has none, nor to a signed-in person", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  rpc.invitation.mockResolvedValue(summary);
  mount(null);
  await toForm();
  expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
  cleanup();
  mount("pat@example.test", true, { providers });
  await screen.findByText("Engineering");
  expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
});

test("a provider that can't be reached says so, and the form stays", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  rpc.invitationProvider.mockRejectedValue(new Error("This identity provider can't be reached"));
  mount(null, true, { providers });
  await toForm();
  await submit("Continue with Acme ID");
  expect((await screen.findByRole("alert")).textContent).toBe("This identity provider can't be reached");
  expect(auth.goTo).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Password")).toBeTruthy();
});

test("back from the provider: the address is fixed, the name filled in, and a password is still asked", async () => {
  rpc.registrationPreview.mockResolvedValue(summary);
  mount(null, true, { providers, returned: confirmed });
  const email = await screen.findByLabelText<HTMLInputElement>("Email");
  expect([email.value, email.readOnly]).toEqual(["new@example.test", true]);
  expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("New at Acme");
  const password = screen.getByLabelText<HTMLInputElement>("Password");
  expect([password.value, password.required]).toEqual(["", true]);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
  fireEvent.change(password, { target: { value: "new-password" } });
  await submit("Create account and accept");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(rpc.registerInvitation).toHaveBeenCalledWith({
    token,
    name: "New at Acme",
    email: "new@example.test",
    password: "new-password",
    provider: "oidc",
  });
  expect(auth.signIn).toHaveBeenCalledWith("new@example.test", "new-password");
});

const mismatch = "Acme ID didn't confirm new@example.test, the address this invitation is for. Use your password below, or another Acme ID account.";
test.each([
  ["email_does_not_match", mismatch],
  ["unable_to_link_account", mismatch],
  ["access_denied", "Continuing with Acme ID didn't finish. Try again, or use your password below."],
  ["constructor", "Continuing with Acme ID didn't finish. Try again, or use your password below."],
])("a provider that came back with %s says why above the form, which still takes a password alone", async (error, words) => {
  rpc.registrationPreview.mockResolvedValue(summary);
  mount(null, true, { providers, returned: { ...confirmed, confirmed: false, name: null, error } });
  expect((await screen.findByRole("alert")).textContent).toBe(words);
  expect(await screen.findByRole("button", { name: "Continue with Acme ID" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new-password" } });
  await submit("Create account and accept");
  expect(await screen.findByText("Invitation accepted")).toBeTruthy();
  expect(rpc.registerInvitation).toHaveBeenCalledWith({ token, name: "New", email: "new@example.test", password: "new-password" });
});

test("back from the provider to an invitation that ended meanwhile, the page says so and offers no form", async () => {
  rpc.registrationPreview.mockRejectedValue(new Error("Invitation unavailable."));
  mount(null, true, { providers, returned: confirmed });
  expect((await screen.findByRole("alert")).textContent).toBe("Invitation unavailable.");
  expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
});

test.each([
  ["account_exists", "new@example.test already has a Dispand account. Sign in to accept the invitation."],
  [
    "account_already_linked_to_different_user",
    "This Acme ID account already signs in to another Dispand account. Choose Create an account to use a password, or another Acme ID account.",
  ],
])("a provider that came back with %s says why above the sign-in form, until the person moves on", (error, words) => {
  mount(null, true, { providers, returned: { ...confirmed, confirmed: false, name: null, error } });
  expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  expect(screen.queryByLabelText("Name")).toBeNull();
  expect(rpc.registrationPreview).not.toHaveBeenCalled();
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe(words);
  expect(alert.compareDocumentPosition(screen.getByLabelText("Email")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByText("Create an account"));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the way back from a provider reads the invitation the browser left from, or says to open the link again", async () => {
  const onReturn = vi.fn();
  const show = (error?: string) =>
    render(
      <I18nextProvider i18n={createI18n("en")}>
        <ProviderReturn error={error} onReturn={onReturn} />
      </I18nextProvider>,
    );
  rpc.invitationReturn.mockResolvedValue({ ...confirmed, confirmed: false, name: null });
  show("email_does_not_match");
  await vi.waitFor(() => expect(onReturn).toHaveBeenCalledWith({ ...confirmed, confirmed: false, name: null, error: "email_does_not_match" }));
  cleanup();
  onReturn.mockClear();
  for (const answer of [() => rpc.invitationReturn.mockResolvedValue(null), () => rpc.invitationReturn.mockRejectedValue(new Error("offline"))]) {
    answer();
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("This step with the provider ended. Open your invitation link again.");
    cleanup();
  }
  expect(onReturn).not.toHaveBeenCalled();
});
