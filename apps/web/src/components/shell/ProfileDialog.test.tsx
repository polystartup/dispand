// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const auth = vi.hoisted(() => ({
  twoFactorState: vi.fn(),
  renewBackupCodes: vi.fn(),
  linkedProviders: vi.fn(),
  unlinkProvider: vi.fn(),
  goTo: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("../../lib/auth-call.ts", async (original) => ({
  ...(await original<typeof import("../../lib/auth-call.ts")>()),
  ...auth,
}));
const { fake } = await import("../../test/fake-api.ts");
const { AuthCallError } = await import("../../lib/auth-call.ts");
const { ProfileDialog } = await import("./ProfileDialog.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open(onOpenChange = vi.fn()) {
  if (!auth.twoFactorState.getMockImplementation()) auth.twoFactorState.mockResolvedValue({ on: false, email: "ada@example.com" });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfileDialog open onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  );
  return onOpenChange;
}

test("ProfileDialog › shows the counter and the hint, saves, and blocks above 1,000", async () => {
  fake.profile.get.mockResolvedValue({ description: "Billing" });
  fake.profile.update.mockResolvedValue({ description: "Refunds" });
  const onOpenChange = open();
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your profile" });
  await vi.waitFor(() => expect(box.value).toBe("Billing"));
  expect(screen.getByText("What you know and can answer. Agents in every workspace you belong to read this to decide whether to ask you.")).toBeTruthy();
  expect(screen.getByText("7 / 1,000")).toBeTruthy();
  // After the password, two-factor sign-in.
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeTruthy();

  const user = userEvent.setup();
  await user.clear(box);
  await user.click(box);
  await user.paste("a".repeat(1001));
  expect(screen.getByText("1,001 / 1,000")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);

  await user.clear(box);
  await user.type(box, "  Refunds ");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.profile.update.mock.calls[0]![0]).toEqual({ description: "  Refunds " });
  await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
});

test("ProfileDialog › a failed save shows the error and keeps the text", async () => {
  fake.profile.get.mockResolvedValue({ description: null });
  fake.profile.update.mockRejectedValue(new Error("Could not save"));
  open();
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your profile" });
  // Disabled until the saved text is read.
  await vi.waitFor(() => expect(box.disabled).toBe(false));
  const user = userEvent.setup();
  await user.type(box, "Billing");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save");
  expect(box.value).toBe("Billing");
});

test("ProfileDialog › reopening shows nothing cached: it waits for what the server has now", async () => {
  fake.profile.get.mockResolvedValueOnce({ description: "Billing" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <ProfileDialog open={isOpen} onOpenChange={vi.fn()} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(true));
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your profile" });
  await vi.waitFor(() => expect(box().value).toBe("Billing"));
  rerender(view(false));
  await vi.waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  // Another person's session: the next read answers differently, and until it does the field is empty and locked.
  fake.profile.get.mockReturnValueOnce(new Promise(() => {}));
  rerender(view(true));
  expect(box().value).toBe("");
  expect(box().disabled).toBe(true);
});

test("ProfileDialog › a failed read on reopening shows no cached text and no way to save", async () => {
  fake.profile.get.mockResolvedValueOnce({ description: "Billing" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <ProfileDialog open={isOpen} onOpenChange={vi.fn()} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(true));
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your profile" });
  await vi.waitFor(() => expect(box().value).toBe("Billing"));
  rerender(view(false));
  await vi.waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  fake.profile.get.mockRejectedValueOnce(new Error("Sign in"));
  rerender(view(true));
  await screen.findByRole("alert");
  expect(box().value).toBe("");
  expect(box().disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
});

test("leaving while the backup codes show asks first, whichever way it is left", async () => {
  fake.profile.get.mockResolvedValue({ description: "Billing" });
  auth.twoFactorState.mockResolvedValue({ on: true, email: "ada@example.com" });
  auth.renewBackupCodes.mockResolvedValue(["aB3d0-fG7h0"]);
  const onOpenChange = open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New backup codes" }));
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  const heading = await screen.findByRole("heading", { name: "Save your backup codes" });
  await vi.waitFor(() => expect(document.activeElement).toBe(heading));
  const question = { name: "Leave without saving your backup codes?" };
  await user.keyboard("{Escape}");
  await user.click(within(screen.getByRole("dialog", question)).getByRole("button", { name: "Go back to the codes" }));
  expect(screen.getByText("aB3d0-fG7h0")).toBeTruthy();
  await vi.waitFor(() => expect(document.activeElement).toBe(heading));
  expect(onOpenChange).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(within(screen.getByRole("dialog", question)).getByRole("button", { name: "Leave" }));
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  // Saved, they are no longer shown: nothing to ask.
  onOpenChange.mockClear();
  await user.click(screen.getByRole("button", { name: "I saved them" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", question)).toBeNull();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

/** Your profile with new backup codes on screen, and Google offered. */
async function withCodes() {
  fake.profile.get.mockResolvedValue({ description: "Billing" });
  fake.auth.status.mockResolvedValue({ needsSetup: false, enrollsAccounts: true, providers: [{ id: "google", name: "Google" }] });
  auth.twoFactorState.mockResolvedValue({ on: true, email: "ada@example.com" });
  auth.renewBackupCodes.mockResolvedValue(["aB3d0-fG7h0"]);
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New backup codes" }));
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  await screen.findByRole("heading", { name: "Save your backup codes" });
  return user;
}

const LEAVE = { name: "Leave without saving your backup codes?" };

test("going to a provider to link it while the backup codes show asks first", async () => {
  auth.linkedProviders.mockResolvedValue([]);
  fake.profile.linkProvider.mockResolvedValue({ url: "https://accounts.example.com/auth" });
  const user = await withCodes();
  await user.click(screen.getByRole("button", { name: "Link Google" }));
  const password = () => within(screen.getByRole("dialog", { name: "Enter your password to link Google" })).getByLabelText("Password");
  await user.type(password(), "right{Enter}");
  await user.click(within(await screen.findByRole("dialog", LEAVE)).getByRole("button", { name: "Go back to the codes" }));
  expect(auth.goTo).not.toHaveBeenCalled();
  // Back where they were, in the password's dialog; the codes are still under it.
  await vi.waitFor(() => expect(document.activeElement).toBe(password()));
  await user.keyboard("{Escape}");
  expect(screen.getByRole("list", { name: "Backup codes" }).textContent).toBe("aB3d0-fG7h0");

  await user.click(screen.getByRole("button", { name: "Link Google" }));
  await user.type(password(), "right{Enter}");
  await user.click(within(await screen.findByRole("dialog", LEAVE)).getByRole("button", { name: "Leave" }));
  expect(auth.goTo).toHaveBeenCalledExactlyOnceWith("https://accounts.example.com/auth");
});

test("signing out from the Unlink dialog while the backup codes show asks first", async () => {
  auth.linkedProviders.mockResolvedValue([{ accountId: "a1", provider: "google", since: new Date("2026-03-04T12:00:00Z") }]);
  auth.unlinkProvider.mockRejectedValue(new AuthCallError(403, "SESSION_NOT_FRESH"));
  auth.signOut.mockResolvedValue(undefined);
  const user = await withCodes();
  const signOut = async () => {
    await user.click(screen.getByRole("button", { name: "Unlink Google" }));
    await user.click(within(screen.getByRole("dialog", { name: /^Unlink Google/ })).getByRole("button", { name: "Unlink Google" }));
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
  };
  await signOut();
  await user.click(within(screen.getByRole("dialog", LEAVE)).getByRole("button", { name: "Go back to the codes" }));
  expect(auth.signOut).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Sign out" })));
  await user.keyboard("{Escape}");
  expect(screen.getByRole("list", { name: "Backup codes" }).textContent).toBe("aB3d0-fG7h0");

  await signOut();
  await user.click(within(screen.getByRole("dialog", LEAVE)).getByRole("button", { name: "Leave" }));
  expect(auth.signOut).toHaveBeenCalledOnce();
});
