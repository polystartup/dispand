// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const auth = vi.hoisted(() => ({ linkedProviders: vi.fn(), unlinkProvider: vi.fn(), goTo: vi.fn(), signOut: vi.fn() }));
vi.mock("../../lib/auth-call.ts", async (original) => ({ ...(await original<typeof import("../../lib/auth-call.ts")>()), ...auth }));
const { fake } = await import("../../test/fake-api.ts");
const { AuthCallError } = await import("../../lib/auth-call.ts");
const { SignInMethods } = await import("./SignInMethods.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const GOOGLE = { id: "google" as const, name: "Google" };

const ROW = { accountId: "a1", provider: "google", since: new Date("2026-03-04T12:00:00Z") };

function show(
  providers: { id: "google" | "microsoft" | "oidc"; name: string }[],
  linked: (typeof ROW)[] | Promise<never> = [],
  returned?: { provider: string; error?: string; email: string },
) {
  fake.auth.status.mockResolvedValue({ needsSetup: false, enrollsAccounts: true, providers });
  auth.linkedProviders.mockImplementation(async () => linked);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SignInMethods returned={returned} onLeave={(go) => go()} />
    </QueryClientProvider>,
  );
  return client;
}

test("the password row has the change entry and never Unlink; no provider offered, no provider row", async () => {
  show([]);
  expect(await screen.findByRole("heading", { name: "Sign-in methods" })).toBeTruthy();
  expect(screen.getByText("Password")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Change password" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Link|Unlink/ })).toBeNull();
});

test("an offered provider that isn't linked says so and can be linked; a linked one that is no longer offered isn't shown", async () => {
  show([GOOGLE], [{ accountId: "a2", provider: "oidc", since: new Date("2026-03-04T12:00:00Z") }]);
  expect(await screen.findByText("Google: not linked")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Link Google" })).toBeTruthy();
  expect(screen.queryByText(/Acme ID/)).toBeNull();
});

test("linking asks the password: a wrong one stays in the dialog, the right one goes to the provider's address, Escape gives the focus back", async () => {
  show([GOOGLE]);
  const user = userEvent.setup();
  const button = await screen.findByRole("button", { name: "Link Google" });
  await user.click(button);
  const dialog = screen.getByRole("dialog", { name: "Enter your password to link Google" });
  fake.profile.linkProvider.mockRejectedValueOnce(new ORPCError("FORBIDDEN", { message: "That password isn't right." }));
  await user.type(within(dialog).getByLabelText("Password"), "wrong{Enter}");
  expect((await within(dialog).findByRole("alert")).textContent).toBe("That password isn't right.");
  expect(fake.profile.linkProvider.mock.calls[0]![0]).toEqual({ provider: "google", password: "wrong" });
  expect(auth.goTo).not.toHaveBeenCalled();

  fake.profile.linkProvider.mockResolvedValueOnce({ url: "https://accounts.example.com/auth?x=1" });
  await user.clear(within(dialog).getByLabelText("Password"));
  await user.type(within(dialog).getByLabelText("Password"), "right{Enter}");
  await vi.waitFor(() => expect(auth.goTo).toHaveBeenCalledWith("https://accounts.example.com/auth?x=1"));

  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(button);
});

test("a linked provider says since when, and Unlink asks first", async () => {
  show([GOOGLE], [{ accountId: "a1", provider: "google", since: new Date("2026-03-04T12:00:00Z") }]);
  auth.unlinkProvider.mockResolvedValue(null);
  const user = userEvent.setup();
  expect(await screen.findByText("Google: linked, since Mar 4, 2026")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Unlink Google" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Unlink Google? You'll sign in with your password.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(auth.unlinkProvider).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Unlink Google" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Unlink Google" }));
  await vi.waitFor(() => expect(auth.unlinkProvider).toHaveBeenCalledWith("a1"));
});

test("an old session can't unlink: it says to sign in again and offers the way", async () => {
  show([GOOGLE], [{ accountId: "a1", provider: "google", since: new Date("2026-03-04T12:00:00Z") }]);
  auth.unlinkProvider.mockRejectedValue(new AuthCallError(403, "SESSION_NOT_FRESH"));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Unlink Google" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Unlink Google" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Sign in again to remove this provider.");
  auth.signOut.mockResolvedValue(undefined);
  await user.click(screen.getByRole("button", { name: "Sign out" }));
  expect(auth.signOut).toHaveBeenCalled();
});

const LINKED_NOW = "Google is linked. Next time, you can press Continue with Google on the sign-in page.";

test("back from a link that ended, a polite line says so, until the provider is unlinked", async () => {
  show([GOOGLE], [ROW], { provider: "google", email: "ada@example.com" });
  expect((await screen.findByText(LINKED_NOW)).getAttribute("role")).toBe("status");
  auth.unlinkProvider.mockResolvedValue(null);
  auth.linkedProviders.mockResolvedValue([]);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Unlink Google" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Unlink Google" }));
  expect(await screen.findByText("Google: not linked")).toBeTruthy();
  expect(screen.queryByText(LINKED_NOW)).toBeNull();
});

test("an address that says a provider is linked when it isn't says nothing", async () => {
  show([GOOGLE], [], { provider: "google", email: "ada@example.com" });
  expect(await screen.findByRole("button", { name: "Link Google" })).toBeTruthy();
  expect(screen.queryByText(LINKED_NOW)).toBeNull();
});

test("until the linked accounts are read no row says linked or not, and a failed read says so", async () => {
  let fail!: (error: Error) => void;
  const client = show([GOOGLE], new Promise((_, reject) => (fail = reject)));
  await vi.waitFor(() => expect(client.isFetching()).toBe(1));
  expect(screen.queryByText(/Google/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  fail(new AuthCallError(500));
  expect((await screen.findByRole("alert")).textContent).toBe("Sign-in methods couldn't load. Reload the page.");
  expect(screen.queryByText(/Google/)).toBeNull();
});

test("a sign-out that fails in the Unlink dialog says so", async () => {
  show([GOOGLE], [ROW]);
  auth.unlinkProvider.mockRejectedValue(new AuthCallError(403, "SESSION_NOT_FRESH"));
  auth.signOut.mockRejectedValue(new AuthCallError(0));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Unlink Google" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Unlink Google" }));
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("Could not sign out. Try again.")).toBeTruthy();
});

test.each([
  [
    "unable_to_link_account",
    "Google didn't confirm ada@example.com as this account's address, so it wasn't linked. Keep signing in with your e-mail address and password.",
  ],
  [
    "email_does_not_match",
    "Google didn't confirm ada@example.com as this account's address, so it wasn't linked. Keep signing in with your e-mail address and password.",
  ],
  ["account_already_linked_to_different_user", "This Google account is already linked to another Dispand account."],
  ["access_denied", "Google wasn't linked. Try again, or keep signing in with your e-mail address and password."],
])("back from the provider with %s, a polite line says what came of it", async (error, text) => {
  show([GOOGLE], [], { provider: "google", error, email: "ada@example.com" });
  const line = await screen.findByText(text);
  expect(line.getAttribute("role")).toBe("status");
});
