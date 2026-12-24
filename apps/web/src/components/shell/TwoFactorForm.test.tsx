// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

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

const OFF = "Off. You sign in with your password only.";
const ON = "On. You sign in with your password and a code from your app.";
const LOST = "Two-factor sign-in is on, but we couldn't show your backup codes. Make new ones now.";
const ENDED = "Your session ended. Sign in again, then try again.";
const LOST_ENDED = "Your session ended, and two-factor sign-in may now be on. Sign in again, then make new backup codes in Your profile.";
const SECRET = "JBSWY3DPEHPK3PXP";
const EMAIL = "ada@example.com";
const totpURI = `otpauth://totp/Dispand:ada%40example.com?secret=${SECRET}&issuer=Dispand`;
const backupCodes = Array.from({ length: 10 }, (_, i) => `aB3d${i}-fG7h${i}`);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

/** What the server answers from now on when asked whether it is on. */
const serverSays = (on: boolean | Error) =>
  auth.twoFactorState.mockImplementation(async () => {
    if (on instanceof Error) throw on;
    return { on, email: EMAIL };
  });

function open(on: boolean | Error, language: "en" | "fr" = "en") {
  serverSays(on);
  auth.startTwoFactor.mockResolvedValue({ totpURI, backupCodes });
  auth.renewBackupCodes.mockResolvedValue(backupCodes);
  const user = userEvent.setup();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient()}>
        <TwoFactorForm />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return user;
}

const press = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(await screen.findByRole("button", { name }));
const title = () => screen.getByRole("heading", { name: "Two-factor sign-in" });

/** Up to the QR code. */
async function atScan() {
  const user = open(false);
  await press(user, "Turn on");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  return { user, code: await screen.findByLabelText<HTMLInputElement>("Code from your app") };
}

/** A call held until `answer` or `refuse`. */
function held(call: ReturnType<typeof vi.fn>) {
  let answer!: (value?: unknown) => void;
  let refuse!: (error: Error) => void;
  call.mockImplementationOnce(() => new Promise((resolve, reject) => ([answer, refuse] = [resolve, reject])));
  return { answer: (value?: unknown) => answer(value), refuse: (error: Error) => refuse(error) };
}

test("off, it says so and turns on: the password, the QR code with its key as text, a code, then the backup codes", async () => {
  const user = open(false);
  expect(await screen.findByText(OFF)).toBeTruthy();
  expect(screen.getByRole("region", { name: "Two-factor sign-in" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  await press(user, "Turn on");
  expect(screen.getByRole("heading", { name: "Step 1 of 3 · Password" })).toBeTruthy();
  const password = screen.getByLabelText("Current password");
  expect(document.activeElement).toBe(password);
  expect(document.getElementById(password.getAttribute("aria-describedby")!)!.textContent).toBe("We ask because this changes how you sign in.");
  await user.type(password, "correct horse");
  await press(user, "Continue");
  expect(auth.startTwoFactor).toHaveBeenCalledWith("correct horse");

  const code = await screen.findByLabelText<HTMLInputElement>("Code from your app");
  expect(screen.getByRole("heading", { name: "Step 2 of 3 · Scan and confirm" })).toBeTruthy();
  expect(document.activeElement).toBe(code);
  expect([code.inputMode, code.autocomplete]).toEqual(["numeric", "one-time-code"]);
  expect(document.getElementById(code.getAttribute("aria-describedby")!)!.textContent).toBe(
    "Scan this QR code with an authenticator app, then enter the 6-digit code it shows.",
  );
  // The link for a phone, which can't scan itself, then the QR code, then the key, in groups of four.
  const link = screen.getByRole("link", { name: "Open in your authenticator app" });
  expect(link.getAttribute("href")).toBe(totpURI);
  expect(link.className).toContain("sm:hidden");
  const image = screen.getByRole("img", { name: "QR code for your authenticator app. The same key is written below." });
  const key = screen.getByText("JBSW Y3DP EHPK 3PXP");
  expect(link.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(image.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText("Can't scan? Enter this key in your app.")).toBeTruthy();
  await press(user, "Copy key");
  expect(await navigator.clipboard.readText()).toBe(SECRET);
  // Not shown before a code proves the app works.
  expect(screen.queryByText(backupCodes[0]!)).toBeNull();

  await user.type(code, "123 456");
  await press(user, "Turn on");
  expect(auth.confirmTwoFactor).toHaveBeenCalledWith("123 456");
  expect(await screen.findByRole("heading", { name: "Save your backup codes" })).toBe(document.activeElement);
  expect(screen.getByRole("heading", { name: "Step 3 of 3 · Backup codes" })).toBeTruthy();
  // The headings say it all.
  expect(screen.queryByText(/^Two-factor sign-in is on/)).toBeNull();
  expect(
    within(screen.getByRole("list", { name: "Backup codes" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(backupCodes);
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByText("Use a backup code if you lose your phone. Each one works once. Keep them somewhere safe. We won't show them again.")).toBeTruthy();
  await press(user, "Copy");
  expect(await navigator.clipboard.readText()).toBe(backupCodes.join("\n"));

  await press(user, "I saved them");
  expect(screen.getByText(ON)).toBeTruthy();
  expect(document.activeElement).toBe(title());
  expect(screen.queryByText(backupCodes[0]!)).toBeNull();
  expect(screen.getByRole("button", { name: "New backup codes" })).toBeTruthy();
});

test("the backup codes download from a blob its link forgets, so the browser's history keeps none of them", async () => {
  const user = open(true);
  await press(user, "New backup codes");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  await screen.findByRole("list");
  expect(document.querySelector("a[href^='data:']")).toBeNull();
  const blobs: Blob[] = [];
  const revoked = vi.fn();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (blob: Blob) => `blob:${blobs.push(blob)}`, revokeObjectURL: revoked }));
  const saved = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect([this.href, this.download]).toEqual(["blob:1", "dispand-backup-codes.txt"]);
  });
  await press(user, "Download as text");
  expect(saved).toHaveBeenCalledOnce();
  const text = await blobs[0]!.text();
  const today = new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date());
  expect(text).toBe(`Dispand backup codes for ${EMAIL}, ${today}\n\n${backupCodes.join("\n")}\n`);
  await vi.waitFor(() => expect(revoked).toHaveBeenCalledWith("blob:1"), { timeout: 3000 });
});

test("leaving the browser tab asks first only while backup codes show and aren't saved", async () => {
  const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  const showCodes = async (user: ReturnType<typeof userEvent.setup>) => {
    await press(user, "New backup codes");
    expect(asks()).toBe(false);
    await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
    await screen.findByRole("list");
  };
  const user = open(true);
  await showCodes(user);
  expect(asks()).toBe(true);
  await press(user, "I saved them");
  expect(asks()).toBe(false);
  // Left without saving them, by closing the profile.
  await showCodes(user);
  expect(asks()).toBe(true);
  cleanup();
  expect(asks()).toBe(false);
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

test("a wrong code keeps the QR code and what was typed; a short one isn't sent; leaving there reads the state again", async () => {
  const { user, code } = await atScan();
  await user.type(code, "123{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Enter the 6-digit code from your app.");
  expect(auth.confirmTwoFactor).not.toHaveBeenCalled();
  await user.clear(code);
  auth.confirmTwoFactor.mockRejectedValue(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "000000{Enter}");
  await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That code didn't work. Codes change every 30 seconds, so enter the latest one."));
  expect(document.activeElement).toBe(screen.getByRole("alert"));
  expect(code.getAttribute("aria-describedby")!.split(" ")).toContain(screen.getByRole("alert").id);
  expect(code.value).toBe("000000");
  expect(screen.getByRole("img")).toBeTruthy();
  const reads = auth.twoFactorState.mock.calls.length;
  await press(user, "Cancel");
  expect(document.activeElement).toBe(title());
  expect(await screen.findByText(OFF)).toBeTruthy();
  expect(auth.twoFactorState.mock.calls.length).toBe(reads + 1);
  expect(screen.queryByText("JBSW Y3DP EHPK 3PXP")).toBeNull();
});

test("turned on with the answer lost, it says it is on and offers new backup codes", async () => {
  const { user, code } = await atScan();
  auth.confirmTwoFactor.mockImplementation(async () => {
    serverSays(true);
    throw new AuthCallError(0);
  });
  await user.type(code, "123456{Enter}");
  expect((await screen.findByText(LOST)).getAttribute("role")).toBe("alert");
  expect(screen.queryByText(ON)).toBeNull();
  await press(user, "New backup codes");
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  await screen.findByRole("list");
  await press(user, "I saved them");
  expect(screen.getByText(ON)).toBeTruthy();
  expect(screen.queryByText(LOST)).toBeNull();
});

test("an answer lost while the server can't be reached stays at the step; left once it can, it says it is on", async () => {
  const { user, code } = await atScan();
  auth.confirmTwoFactor.mockImplementation(async () => {
    serverSays(new AuthCallError(0));
    throw new AuthCallError(0);
  });
  await user.type(code, "123456{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the server. Try again.");
  expect(screen.getByRole("img")).toBeTruthy();
  serverSays(true);
  await press(user, "Cancel");
  expect(await screen.findByText(LOST)).toBeTruthy();
});

test("turned on with the answer lost and the session with it, it says two-factor may be on and to make new codes after signing in", async () => {
  const { user, code } = await atScan();
  // The new session's cookie was in the lost answer.
  auth.confirmTwoFactor.mockImplementation(async () => {
    serverSays(new AuthCallError(401));
    throw new AuthCallError(0);
  });
  await user.type(code, "123456{Enter}");
  expect(await screen.findByText(LOST_ENDED)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
  expect(screen.queryByText(ENDED)).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

test("a code sent again after its first answer was lost, refused because the session ended, still says two-factor may be on", async () => {
  const { user, code } = await atScan();
  serverSays(new AuthCallError(0));
  auth.confirmTwoFactor.mockRejectedValueOnce(new AuthCallError(0));
  await user.type(code, "123456{Enter}");
  await screen.findByText("Could not reach the server. Try again.");
  serverSays(new AuthCallError(401));
  auth.confirmTwoFactor.mockRejectedValueOnce(new AuthCallError(401, "INVALID_TWO_FACTOR_COOKIE"));
  await user.type(code, "{Enter}");
  expect(await screen.findByText(LOST_ENDED)).toBeTruthy();
});

test.each([0, 502])("new backup codes whose answer is lost (%i) are said to be missing once the dialog is left", async (status) => {
  const user = open(true);
  await press(user, "New backup codes");
  auth.renewBackupCodes.mockRejectedValueOnce(new AuthCallError(400, "INVALID_PASSWORD"));
  await user.type(screen.getByLabelText("Current password"), "nope{Enter}");
  await screen.findByText("That password isn't right. Try again.");
  // A refusal changed nothing: the saved codes still work.
  expect(screen.queryByText(LOST)).toBeNull();
  auth.renewBackupCodes.mockRejectedValueOnce(new AuthCallError(status));
  await press(user, "Get new codes");
  await vi.waitFor(() => expect(auth.renewBackupCodes).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(screen.getByRole("button", { name: "Get new codes" })).toBeTruthy());
  await press(user, "Cancel");
  expect((await screen.findByText(LOST)).getAttribute("role")).toBe("alert");
  expect(screen.queryByText(ON)).toBeNull();
});

test("turned off with the answer lost, the dialog stays until it is left, then the profile says it is off", async () => {
  const user = open(true);
  await press(user, "Turn off");
  auth.stopTwoFactor.mockImplementation(async () => {
    serverSays(false);
    throw new AuthCallError(0);
  });
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the server. Try again.");
  expect(screen.getByRole("dialog", { name: "Turn off two-factor sign-in?" })).toBeTruthy();
  await press(user, "Keep it on");
  expect(await screen.findByText(OFF)).toBeTruthy();
  expect(screen.queryByText(ON)).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(title()));
});

test("a second press does nothing while a call runs, and its step can't be left", async () => {
  const user = open(false);
  await press(user, "Turn on");
  const start = held(auth.startTwoFactor);
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  const checking = screen.getByRole<HTMLButtonElement>("button", { name: "Checking password…" });
  expect([checking.getAttribute("aria-disabled"), checking.disabled]).toEqual(["true", false]);
  await user.click(checking);
  await press(user, "Cancel");
  expect(auth.startTwoFactor).toHaveBeenCalledOnce();
  start.answer({ totpURI, backupCodes });
  const confirm = held(auth.confirmTwoFactor);
  await user.type(await screen.findByLabelText("Code from your app"), "123456{Enter}");
  await press(user, "Checking code…");
  expect(auth.confirmTwoFactor).toHaveBeenCalledOnce();
  confirm.answer();
  await press(user, "I saved them");

  // New codes: the ones shown are always the last made, since no other call starts before the answer.
  await press(user, "New backup codes");
  const renew = held(auth.renewBackupCodes);
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  await press(user, "Getting new codes…");
  await user.keyboard("{Escape}");
  await press(user, "Cancel");
  expect(screen.getByRole("dialog", { name: "Get new backup codes?" })).toBeTruthy();
  expect(auth.renewBackupCodes).toHaveBeenCalledOnce();
  renew.answer(["nEw00-cOd00"]);
  expect((await screen.findAllByRole("listitem")).map((li) => li.textContent)).toEqual(["nEw00-cOd00"]);
});

test("turning it off asks for the password in one dialog, which gives the focus back when it is kept on", async () => {
  const user = open(true);
  expect(await screen.findByText(ON)).toBeTruthy();
  await press(user, "Turn off");
  const dialog = within(screen.getByRole("dialog", { name: "Turn off two-factor sign-in?" }));
  expect(dialog.getByText("You will sign in with your password only.")).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByLabelText("Current password"));
  await user.click(dialog.getByRole("button", { name: "Keep it on" }));
  expect(auth.stopTwoFactor).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Turn off" })));

  await press(user, "Turn off");
  auth.stopTwoFactor.mockRejectedValueOnce(new AuthCallError(400, "INVALID_PASSWORD"));
  await user.type(screen.getByLabelText("Current password"), "correct horse{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right. Try again.");
  const stop = held(auth.stopTwoFactor);
  const confirm = screen.getByRole("button", { name: "Turn off" });
  expect(confirm.dataset.variant).toBe("destructive");
  await user.click(confirm);
  await press(user, "Turning off…");
  expect(auth.stopTwoFactor).toHaveBeenCalledTimes(2);
  stop.answer();
  expect(await screen.findByText(OFF)).toBeTruthy();
  expect(auth.stopTwoFactor).toHaveBeenLastCalledWith("correct horse");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Two-factor sign-in is off.");
  await vi.waitFor(() => expect(document.activeElement).toBe(title()));
});

test("new backup codes ask for the password and say the old ones will stop working", async () => {
  const user = open(true);
  await press(user, "New backup codes");
  const dialog = within(screen.getByRole("dialog", { name: "Get new backup codes?" }));
  expect(dialog.getByText("Your old codes will stop working.")).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New backup codes" })));
  await press(user, "New backup codes");
  await user.type(screen.getByLabelText("Current password"), "correct horse");
  await press(user, "Get new codes");
  expect(auth.renewBackupCodes).toHaveBeenCalledWith("correct horse");
  const heading = await screen.findByRole("heading", { name: "Save your backup codes" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.activeElement).toBe(heading);
  // Not a step of turning it on.
  expect(screen.queryByText(/^Step/)).toBeNull();
  expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(10);
  await press(user, "I saved them");
  expect(screen.getByText(ON)).toBeTruthy();
});

test("where the browser refuses the clipboard, the text is selected to copy by hand", async () => {
  const { user, code } = await atScan();
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("refused"));
  await press(user, "Copy key");
  expect((await screen.findByRole("alert")).textContent).toBe("Copy it yourself: it is selected.");
  expect(getSelection()!.toString()).toBe("JBSW Y3DP EHPK 3PXP");
  await user.type(code, "123456{Enter}");
  await screen.findByRole("list");
  await press(user, "Copy");
  expect((await screen.findByRole("alert")).textContent).toBe("Copy it yourself: it is selected.");
  expect(getSelection()!.toString()).toContain(backupCodes[9]);
});

test("a state that can't be read says so and offers nothing to change", async () => {
  open(new AuthCallError(0));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the server. Try again.");
  expect(screen.queryByRole("button")).toBeNull();
});

test("an ended session says so with a link to sign in, when the state is read and when a change is refused; it never reads as off", async () => {
  open(new AuthCallError(401));
  expect((await screen.findByRole("alert")).textContent).toBe(ENDED);
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toMatch(/^\/login\?redirect=%2F/);
  expect(screen.queryByText(OFF)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();

  // Ended after it was read: coming back to the tab reads it again.
  open(false);
  await screen.findByText(OFF);
  serverSays(new AuthCallError(401));
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  onTestFinished(() => focusManager.setFocused(undefined));
  expect((await screen.findByRole("alert")).textContent).toBe(ENDED);
  expect(screen.queryByText(OFF)).toBeNull();
  cleanup();

  const { user, code } = await atScan();
  // With no session, Better Auth looks for a sign-in waiting for its code, and finds none.
  auth.confirmTwoFactor.mockRejectedValue(new AuthCallError(401, "INVALID_TWO_FACTOR_COOKIE"));
  serverSays(new AuthCallError(401));
  await user.type(code, "123456{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe(ENDED);
  expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
});

test("it reads in French", async () => {
  const user = open(true, "fr");
  expect(await screen.findByText("Activée. Vous vous connectez avec votre mot de passe et un code de votre application.")).toBeTruthy();
  await press(user, "Désactiver");
  expect(screen.getByRole("dialog", { name: "Désactiver la connexion en deux étapes ?" })).toBeTruthy();
  await user.type(screen.getByLabelText("Mot de passe actuel"), "x{Enter}");
  expect(await screen.findByText("Désactivée. Vous vous connectez avec votre seul mot de passe.")).toBeTruthy();
});
