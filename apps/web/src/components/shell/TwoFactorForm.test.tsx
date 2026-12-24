// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({
  twoFactorState: vi.fn(),
  startTwoFactor: vi.fn(),
  confirmTwoFactor: vi.fn(),
  stopTwoFactor: vi.fn(),
  renewBackupCodes: vi.fn(),
}));
vi.mock("../../lib/auth-call.ts", async (original) => ({ ...(await original<typeof import("../../lib/auth-call.ts")>()), ...auth }));
const { AuthCallError } = await import("../../lib/auth-call.ts");
const { createI18n } = await import("../../lib/i18n.ts");
const { TwoFactorForm } = await import("./TwoFactorForm.tsx");

const OFF = "Off. Signing in asks only for your password.";
const ON = "On. Signing in asks for a code from your app.";
const SECRET = "JBSWY3DPEHPK3PXP";
const totpURI = `otpauth://totp/Dispand:ada%40example.com?secret=${SECRET}&issuer=Dispand`;
const backupCodes = Array.from({ length: 10 }, (_, i) => `aB3d${i}-fG7h${i}`);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open(on: boolean | Error, language: "en" | "fr" = "en") {
  auth.twoFactorState.mockImplementation(async () => {
    if (on instanceof Error) throw on;
    return { on, email: "ada@example.com" };
  });
  auth.startTwoFactor.mockResolvedValue({ totpURI, backupCodes });
  auth.renewBackupCodes.mockResolvedValue(backupCodes);
  const user = userEvent.setup();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TwoFactorForm />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return user;
}

const press = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(await screen.findByRole("button", { name }));

/** Up to the QR code. */
async function atScan() {
  const user = open(false);
  await press(user, "Turn on");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  return { user, code: await screen.findByLabelText<HTMLInputElement>("Code from your app") };
}

test("off, it says so and turns on: the password, the QR code with its key as text, a code, then the backup codes", async () => {
  const user = open(false);
  expect(await screen.findByText(OFF)).toBeTruthy();
  expect(screen.getByRole("region", { name: "Two-factor sign-in" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  await press(user, "Turn on");
  const password = screen.getByLabelText("Current password");
  expect(document.activeElement).toBe(password);
  expect(screen.getByText("Enter your password to continue.")).toBeTruthy();
  await user.type(password, "correct horse{Enter}");
  expect(auth.startTwoFactor).toHaveBeenCalledWith("correct horse");

  const code = await screen.findByLabelText<HTMLInputElement>("Code from your app");
  expect(document.activeElement).toBe(code);
  expect([code.inputMode, code.autocomplete]).toEqual(["numeric", "one-time-code"]);
  expect(screen.getByRole("img", { name: "QR code for your authenticator app" })).toBeTruthy();
  expect(screen.getByText(SECRET)).toBeTruthy();
  await press(user, "Copy key");
  expect(await navigator.clipboard.readText()).toBe(SECRET);
  // Not shown before a code proves the app works.
  expect(screen.queryByText(backupCodes[0]!)).toBeNull();

  await user.type(code, "123 456");
  await press(user, "Confirm");
  expect(auth.confirmTwoFactor).toHaveBeenCalledWith("123 456");
  const list = await screen.findByRole("list", { name: "Backup codes" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(backupCodes);
  expect(screen.queryByRole("img")).toBeNull();
  const text = screen.getByText("Each code works once if you lose your phone. Keep them somewhere safe: we won't show them again.");
  expect(document.activeElement).toBe(text);
  await press(user, "Copy");
  expect(await navigator.clipboard.readText()).toBe(backupCodes.join("\n"));
  const file = screen.getByRole<HTMLAnchorElement>("link", { name: "Download as text" });
  expect(file.download).toMatch(/\.txt$/);
  expect(decodeURIComponent(file.href.split(",")[1]!).trim()).toBe(backupCodes.join("\n"));

  await press(user, "I saved them");
  const state = screen.getByText(ON);
  expect(document.activeElement).toBe(state);
  expect(screen.queryByText(backupCodes[0]!)).toBeNull();
  expect(screen.getByRole("button", { name: "New backup codes" })).toBeTruthy();
});

test("a wrong password is said at its field, which keeps it", async () => {
  const user = open(false);
  auth.startTwoFactor.mockRejectedValue(new AuthCallError(400, "INVALID_PASSWORD"));
  await press(user, "Turn on");
  const password = screen.getByLabelText<HTMLInputElement>("Current password");
  await user.type(password, "nope{Enter}");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("That password isn't right. Try again.");
  expect(document.activeElement).toBe(alert);
  expect(password.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
  expect(password.value).toBe("nope");
});

test("a wrong code keeps the QR code and what was typed; leaving there leaves it off", async () => {
  const { user, code } = await atScan();
  auth.confirmTwoFactor.mockRejectedValue(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "000000{Enter}");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("That code didn't work. Codes change every 30 seconds, so enter the latest one.");
  expect(document.activeElement).toBe(alert);
  expect(code.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
  expect(code.value).toBe("000000");
  expect(screen.getByRole("img")).toBeTruthy();
  await press(user, "Cancel");
  expect(screen.getByText(OFF)).toBe(document.activeElement);
  expect(screen.queryByText(SECRET)).toBeNull();
});

test("turning it off asks for the password, then to confirm; cancelled, it stays on", async () => {
  const user = open(true);
  expect(await screen.findByText(ON)).toBeTruthy();
  const question = "Turn off two-factor sign-in? Signing in will ask only for your password.";
  await press(user, "Turn off");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  expect(screen.getByText(question)).toBe(document.activeElement);
  await press(user, "Cancel");
  expect(screen.getByText(ON)).toBeTruthy();
  expect(auth.stopTwoFactor).not.toHaveBeenCalled();

  await press(user, "Turn off");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  const confirm = screen.getByRole("button", { name: "Turn off" });
  expect(confirm.dataset.variant).toBe("destructive");
  auth.stopTwoFactor.mockRejectedValueOnce(new AuthCallError(400, "INVALID_PASSWORD"));
  await user.click(confirm);
  // The server checks the password with the change: refused, the password is asked again.
  expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right. Try again.");
  expect(screen.queryByText(question)).toBeNull();
  await user.type(screen.getByLabelText("Current password"), "{Enter}");
  await press(user, "Turn off");
  expect(auth.stopTwoFactor).toHaveBeenLastCalledWith("correct horse");
  expect(await screen.findByText(OFF)).toBe(document.activeElement);
});

test("new backup codes ask for the password and say the old ones no longer work", async () => {
  const user = open(true);
  await press(user, "New backup codes");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  expect(auth.renewBackupCodes).toHaveBeenCalledWith("correct horse");
  expect(await screen.findByText(/Your old codes no longer work\./)).toBe(document.activeElement);
  expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(10);
  await press(user, "I saved them");
  expect(screen.getByText(ON)).toBeTruthy();
});

test("where the browser refuses the clipboard, the codes are there to copy by hand", async () => {
  const user = open(true);
  await press(user, "New backup codes");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  await screen.findByRole("list");
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("refused"));
  await press(user, "Copy");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not copy. Select the text and copy it yourself.");
});

test("a state that can't be read says so and offers nothing to change", async () => {
  open(new AuthCallError(0));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the server. Try again.");
  expect(screen.queryByRole("button")).toBeNull();
});

test("it reads in French", async () => {
  const user = open(true, "fr");
  expect(await screen.findByText("Activée. La connexion demande un code de votre application.")).toBeTruthy();
  await press(user, "Désactiver");
  await user.type(screen.getByLabelText("Mot de passe actuel"), "x{Enter}");
  expect(screen.getByText("Désactiver la connexion en deux étapes ? La connexion ne demandera plus que votre mot de passe.")).toBeTruthy();
});
