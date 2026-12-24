// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({ signIn: vi.fn(), signInWithCode: vi.fn() }));
vi.mock("../../lib/auth-call.ts", async (original) => ({ ...(await original<typeof import("../../lib/auth-call.ts")>()), ...auth }));
const { AuthCallError } = await import("../../lib/auth-call.ts");
const { createI18n } = await import("../../lib/i18n.ts");
const { SignInForm } = await import("./SignInForm.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** The form once a correct password is answered with a need for a code. */
async function atCode(props: { email?: string } = {}) {
  auth.signIn.mockResolvedValue({ needsCode: true });
  const onSuccess = vi.fn();
  const user = userEvent.setup();
  render(<SignInForm onSuccess={onSuccess} {...props} />);
  if (!props.email) await user.type(screen.getByLabelText("Email"), "ada@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return { user, onSuccess, code: await screen.findByLabelText<HTMLInputElement>("Code") };
}

test("a password alone signs in when no code is asked", async () => {
  auth.signIn.mockResolvedValue({ needsCode: false });
  const onSuccess = vi.fn();
  const user = userEvent.setup();
  render(<SignInForm email="ada@example.com" onSuccess={onSuccess} />);
  await user.type(screen.getByLabelText("Password"), "correct horse{Enter}");
  await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(screen.queryByLabelText("Code")).toBeNull();
});

test("a correct password then asks for a code, under the email, with the focus in its field; the code signs in", async () => {
  const { user, onSuccess, code } = await atCode();
  expect(onSuccess).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(code);
  expect(code.autocomplete).toBe("one-time-code");
  expect(screen.queryByLabelText("Password")).toBeNull();
  const email = screen.getByLabelText<HTMLInputElement>("Email");
  expect([email.value, email.readOnly]).toEqual(["ada@example.com", true]);
  expect(document.getElementById(code.getAttribute("aria-describedby")!)!.textContent).toBe(
    "Open your authenticator app. Lost your phone? Enter a backup code.",
  );
  // Nothing offers to trust this device.
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.type(code, "123 456{Enter}");
  expect(auth.signInWithCode).toHaveBeenCalledWith("123 456");
  await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
});

test("a wrong code is said in place, tied to the field, focused, and what was typed stays", async () => {
  const { user, onSuccess, code } = await atCode();
  auth.signInWithCode.mockRejectedValue(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "000000{Enter}");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("That code is wrong or expired. Codes change every 30 seconds.");
  expect(document.activeElement).toBe(alert);
  expect(code.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
  expect(code.getAttribute("aria-invalid")).toBe("true");
  expect(code.value).toBe("000000");
  expect(onSuccess).not.toHaveBeenCalled();
});

test("a locked account stays at the code; a sign-in with no tries left goes back to the password, with the same words", async () => {
  const { user, code } = await atCode();
  auth.signInWithCode.mockRejectedValueOnce(new AuthCallError(429, "ACCOUNT_TEMPORARILY_LOCKED"));
  await user.type(code, "000000{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Too many tries. Wait a few minutes and try again.");
  expect(screen.getByLabelText("Code")).toBe(code);
  auth.signInWithCode.mockRejectedValueOnce(new AuthCallError(400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"));
  await user.type(code, "{Enter}");
  expect(await screen.findByLabelText("Password")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("Too many tries. Wait a few minutes and try again.");
});

test("a code step left too long goes back to the password, the email kept and the reason focused", async () => {
  const { user, code } = await atCode();
  auth.signInWithCode.mockRejectedValue(new AuthCallError(401, "INVALID_TWO_FACTOR_COOKIE"));
  await user.type(code, "123456{Enter}");
  expect(await screen.findByLabelText("Password")).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Email").value).toBe("ada@example.com");
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe("This sign-in took too long. Enter your password again.");
  expect(document.activeElement).toBe(alert);
});

test("Back returns to the password step to use another account", async () => {
  const { user } = await atCode();
  await user.click(screen.getByRole("button", { name: "Back" }));
  const email = screen.getByLabelText<HTMLInputElement>("Email");
  expect(email.readOnly).toBe(false);
  expect(document.activeElement).toBe(email);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the code step reads in French", async () => {
  auth.signIn.mockResolvedValue({ needsCode: true });
  const user = userEvent.setup();
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <SignInForm email="ada@example.com" onSuccess={vi.fn()} />
    </I18nextProvider>,
  );
  await user.type(screen.getByLabelText("Mot de passe"), "x{Enter}");
  await screen.findByLabelText("Code");
  expect(screen.getByText("Ouvrez votre application d’authentification. Téléphone perdu ? Saisissez un code de secours.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retour" })).toBeTruthy();
});
