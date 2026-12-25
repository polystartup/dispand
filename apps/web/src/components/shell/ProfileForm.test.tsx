// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const auth = vi.hoisted(() => ({ twoFactorState: vi.fn(), renewBackupCodes: vi.fn() }));
vi.mock("../../lib/auth-call.ts", async (original) => ({
  ...(await original<typeof import("../../lib/auth-call.ts")>()),
  ...auth,
}));
const { fake } = await import("../../test/fake-api.ts");
const { ProfileDialog, ProfileForm } = await import("./ProfileForm.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open() {
  if (!auth.twoFactorState.getMockImplementation()) auth.twoFactorState.mockResolvedValue({ on: false, email: "ada@example.com" });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfileForm />
    </QueryClientProvider>,
  );
}

/** The window Your profile opens in without a workspace, which also holds the password and two-factor sign-in. */
function openDialog(onOpenChange = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfileDialog open onOpenChange={onOpenChange} returnFocus={() => {}} />
    </QueryClientProvider>,
  );
  return onOpenChange;
}

test("Your profile › shows the counter, saves, says so, and blocks above 1,000", async () => {
  fake.profile.get.mockResolvedValue({ description: "Billing" });
  fake.profile.update.mockResolvedValue({ description: "Refunds" });
  open();
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Profile description" });
  await vi.waitFor(() => expect(box.value).toBe("Billing"));
  expect(screen.getByText("7 / 1,000")).toBeTruthy();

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
  expect((await screen.findByRole("status")).textContent).toBe("Saved.");
});

test("Your profile › a failed save shows the error and keeps the text", async () => {
  fake.profile.get.mockResolvedValue({ description: null });
  fake.profile.update.mockRejectedValue(new Error("Could not save"));
  open();
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Profile description" });
  // Disabled until the saved text is read.
  await vi.waitFor(() => expect(box.disabled).toBe(false));
  const user = userEvent.setup();
  await user.type(box, "Billing");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save");
  expect(box.value).toBe("Billing");
});

test("Your profile › opened again, it shows nothing cached: it waits for what the server has now", async () => {
  fake.profile.get.mockResolvedValueOnce({ description: "Billing" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (isOpen: boolean) => <QueryClientProvider client={client}>{isOpen && <ProfileForm />}</QueryClientProvider>;
  const { rerender } = render(view(true));
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Profile description" });
  await vi.waitFor(() => expect(box().value).toBe("Billing"));
  rerender(view(false));
  await vi.waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  // Another person's session: the next read answers differently, and until it does the field is empty and locked.
  fake.profile.get.mockReturnValueOnce(new Promise(() => {}));
  rerender(view(true));
  expect(box().value).toBe("");
  expect(box().disabled).toBe(true);
});

test("Your profile › a failed read on reopening shows no cached text and no way to save", async () => {
  fake.profile.get.mockResolvedValueOnce({ description: "Billing" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (isOpen: boolean) => <QueryClientProvider client={client}>{isOpen && <ProfileForm />}</QueryClientProvider>;
  const { rerender } = render(view(true));
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Profile description" });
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
  const onOpenChange = openDialog();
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

  await user.keyboard("{Escape}");
  await user.click(within(screen.getByRole("dialog", question)).getByRole("button", { name: "Leave" }));
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  // Saved, they are no longer shown: nothing to ask.
  onOpenChange.mockClear();
  await user.click(screen.getByRole("button", { name: "I saved them" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", question)).toBeNull();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});
