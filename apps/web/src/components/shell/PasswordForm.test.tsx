// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

const changePassword = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-call.ts", async (original) => ({ ...(await original<typeof import("../../lib/auth-call.ts")>()), changePassword }));
const { AuthCallError } = await import("../../lib/auth-call.ts");
const { PasswordForm } = await import("./PasswordForm.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function fill(current: string, next: string) {
  const user = userEvent.setup();
  render(<PasswordForm />);
  await user.click(screen.getByRole("button", { name: "Change password" }));
  await user.type(screen.getByLabelText("Current password"), current);
  await user.type(screen.getByLabelText("New password"), next);
  await user.click(screen.getByRole("button", { name: "Save password" }));
}

test("PasswordForm › saves the new password and says the other devices were signed out", async () => {
  changePassword.mockResolvedValue({ token: "t" });
  await fill("old-password", "new-password");
  expect(changePassword).toHaveBeenCalledWith("old-password", "new-password");
  expect((await screen.findByRole("status")).textContent).toBe("Password changed. Your other devices were signed out.");
  expect(screen.queryByLabelText("Current password")).toBeNull();
});

test("PasswordForm › a 400 means the current password is wrong, and the fields stay", async () => {
  changePassword.mockRejectedValue(new AuthCallError(400));
  await fill("wrong", "new-password");
  expect((await screen.findByRole("alert")).textContent).toBe("Your current password is wrong.");
  expect(screen.getByLabelText<HTMLInputElement>("New password").value).toBe("new-password");
});

test("PasswordForm › a new password under 8 or over 128 characters isn't sent, nor cut", async () => {
  await fill("old-password", "short");
  expect((await screen.findByRole("alert")).textContent).toBe("Use 8 to 128 characters.");
  cleanup();
  await fill("old-password", "x".repeat(129));
  expect((await screen.findByRole("alert")).textContent).toBe("Use 8 to 128 characters.");
  expect(changePassword).not.toHaveBeenCalled();
});

test("PasswordForm › too many attempts says so", async () => {
  changePassword.mockRejectedValue(new AuthCallError(429));
  await fill("old-password", "new-password");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Too many attempts/);
});
