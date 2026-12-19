// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { Route } = await import("./reset-password.tsx");
const ResetPassword = Route.options.component!;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function submit(code: string) {
  const user = userEvent.setup();
  render(<ResetPassword />);
  await user.type(screen.getByLabelText("Email"), "ada@example.com");
  await user.type(screen.getByLabelText("New password"), "a brand new one");
  await user.type(screen.getByLabelText("Setup code"), code);
  await user.click(screen.getByRole("button", { name: "Set new password" }));
}

test("reset password › sends the address, the new password and the code, then answers the same whether or not the account exists", async () => {
  fake.auth.resetPassword.mockResolvedValue({ done: true });
  await submit("the-code");
  expect(fake.auth.resetPassword).toHaveBeenCalledWith({ email: "ada@example.com", password: "a brand new one", setupCode: "the-code" });
  expect((await screen.findByRole("status")).textContent).toBe(
    "If an account uses this email, its password is now the new one and its devices were signed out.",
  );
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
});

test("reset password › a wrong code says so and clears the code, keeping the rest", async () => {
  fake.auth.resetPassword.mockRejectedValue(new ORPCError("FORBIDDEN"));
  await submit("wrong");
  expect((await screen.findByRole("alert")).textContent).toBe("The setup code is wrong.");
  expect(screen.getByLabelText<HTMLInputElement>("Setup code").value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>("Email").value).toBe("ada@example.com");
});

test("reset password › too many wrong codes says to wait", async () => {
  fake.auth.resetPassword.mockRejectedValue(new ORPCError("TOO_MANY_REQUESTS"));
  await submit("the-code");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Too many attempts/);
});

test("reset password › sends to setup before the first account, to sign-in where the server doesn't make its accounts, and opens otherwise", () => {
  const beforeLoad = Route.options.beforeLoad as unknown as (match: { context: { auth: { needsSetup: boolean; enrollsAccounts: boolean } } }) => void;
  const goes = (needsSetup: boolean, enrollsAccounts: boolean) => {
    try {
      beforeLoad({ context: { auth: { needsSetup, enrollsAccounts } } });
      return "opens";
    } catch (thrown) {
      return (thrown as { options: { to: string } }).options.to;
    }
  };
  expect(goes(true, true)).toBe("/setup");
  expect(goes(false, false)).toBe("/login");
  expect(goes(false, true)).toBe("opens");
});
