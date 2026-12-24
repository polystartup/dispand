// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("../../lib/auth-call.ts", async (original) => ({
  ...(await original<typeof import("../../lib/auth-call.ts")>()),
  twoFactorState: async () => ({ on: false, email: "ada@example.com" }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { ProfileForm } = await import("./ProfileForm.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfileForm />
    </QueryClientProvider>,
  );
}

test("Your profile › shows the counter, saves, says so, and blocks above 1,000", async () => {
  fake.profile.get.mockResolvedValue({ description: "Billing" });
  fake.profile.update.mockResolvedValue({ description: "Refunds" });
  open();
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Profile description" });
  await vi.waitFor(() => expect(box.value).toBe("Billing"));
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
