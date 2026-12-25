// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({ signIn: vi.fn(), signInWithCode: vi.fn(), signInWithProvider: vi.fn() }));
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

const WRONG = "That code didn't work. Codes change every 30 seconds, so enter the latest one.";
const LOST = "Lost your phone? Enter a backup code.";
const described = (code: HTMLElement) =>
  code
    .getAttribute("aria-describedby")!
    .split(" ")
    .map((id) => document.getElementById(id)!.textContent)
    .join(" ");

test("a correct password then asks for a code, saying who signs in, with the focus in its field; the code signs in", async () => {
  const { user, onSuccess, code } = await atCode();
  expect(onSuccess).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(code);
  expect(screen.getByRole("heading", { name: "Enter your code" })).toBeTruthy();
  expect(screen.getByText("Signing in as ada@example.com")).toBeTruthy();
  expect(screen.queryByLabelText("Password")).toBeNull();
  // Letters too: a backup code is typed here. No length limit: a pasted code with spaces would be cut.
  expect(["inputmode", "autocapitalize", "autocorrect", "spellcheck", "autocomplete", "maxlength"].map((name) => code.getAttribute(name))).toEqual([
    "text",
    "off",
    "off",
    "false",
    "one-time-code",
    null,
  ]);
  expect(described(code)).toBe(`Open your authenticator app. ${LOST}`);
  expect(screen.getByText("No backup code? Ask the owner of your organization to turn it off.")).toBeTruthy();
  // Nothing offers to trust this device.
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.type(code, "123 456");
  // Six digits typed send nothing by themselves.
  expect(auth.signInWithCode).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(auth.signInWithCode).toHaveBeenCalledWith("123 456");
  await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
});

test("while a code is checked, the button says so and a second press does nothing", async () => {
  const { user, onSuccess, code } = await atCode();
  let done!: () => void;
  auth.signInWithCode.mockImplementation(() => new Promise<void>((resolve) => (done = resolve)));
  await user.type(code, "123456{Enter}");
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Checking code…" });
  expect([button.getAttribute("aria-disabled"), button.disabled]).toEqual(["true", false]);
  await user.click(button);
  await user.type(code, "{Enter}");
  // Nor does Back leave: the code would still sign them in.
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByLabelText("Code")).toBe(code);
  expect(auth.signInWithCode).toHaveBeenCalledOnce();
  done();
  await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
});

test("a wrong code is said in place, tied to the field, which keeps the focus with its text selected", async () => {
  const { user, onSuccess, code } = await atCode();
  auth.signInWithCode.mockRejectedValue(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "000000");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect((await screen.findByRole("alert")).textContent).toBe(WRONG);
  expect(document.activeElement).toBe(code);
  expect([code.value, code.selectionStart, code.selectionEnd]).toEqual(["000000", 0, 6]);
  expect(described(code)).toBe(`${WRONG} Open your authenticator app. ${LOST}`);
  expect(code.getAttribute("aria-invalid")).toBe("true");
  expect(onSuccess).not.toHaveBeenCalled();
});

test("a locked account stays at the code, without the offer of a backup code, which the lock covers too", async () => {
  const { user, code } = await atCode();
  auth.signInWithCode.mockRejectedValueOnce(new AuthCallError(429, "ACCOUNT_TEMPORARILY_LOCKED"));
  await user.type(code, "000000{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Too many attempts. Wait a few minutes, then try again.");
  expect(document.activeElement).toBe(code);
  expect(screen.queryByText(/Lost your phone\?/)).toBeNull();
  auth.signInWithCode.mockRejectedValueOnce(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "{Enter}");
  await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe(WRONG));
  expect(described(code)).toContain(LOST);
});

test.each([
  ["left too long", new AuthCallError(401, "INVALID_TWO_FACTOR_COOKIE"), "This sign-in took too long. Enter your password again."],
  ["with no tries left", new AuthCallError(400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"), "Too many attempts. Wait a few minutes, then try again."],
])("a code step %s goes back to the password, focused, the email kept and the reason said", async (_, refusal, words) => {
  const { user, code } = await atCode();
  auth.signInWithCode.mockRejectedValue(refusal);
  await user.type(code, "123456{Enter}");
  const password = await screen.findByLabelText("Password");
  expect(document.activeElement).toBe(password);
  expect(screen.getByLabelText<HTMLInputElement>("Email").value).toBe("ada@example.com");
  expect(screen.getByRole("alert").textContent).toBe(words);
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
  const code = await screen.findByLabelText("Code");
  expect(screen.getByRole("heading", { name: "Saisissez votre code" })).toBeTruthy();
  expect(screen.getByText("Connexion en tant que ada@example.com")).toBeTruthy();
  expect(described(code)).toBe("Ouvrez votre application d’authentification. Téléphone perdu ? Saisissez un code de secours.");
  expect(screen.getByText("Pas de code de secours ? Demandez au propriétaire de votre organisation de la désactiver.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retour" })).toBeTruthy();
  auth.signInWithCode.mockRejectedValue(new AuthCallError(401, "INVALID_CODE"));
  await user.type(code, "000000{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Ce code n’a pas fonctionné. Les codes changent toutes les 30 secondes : saisissez le dernier affiché.",
  );
});

const PROVIDERS = [
  { id: "google" as const, name: "Google" },
  { id: "oidc" as const, name: "Acme ID" },
];

test("no provider, nothing new; each offered one is a button that starts its sign-in and comes back to where a password lands", async () => {
  const { unmount } = render(<SignInForm onSuccess={vi.fn()} providers={[]} />);
  expect(screen.queryByText("or")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Continue with/ })).toBeNull();
  unmount();

  auth.signInWithProvider.mockResolvedValue(null);
  const user = userEvent.setup();
  render(<SignInForm onSuccess={vi.fn()} providers={PROVIDERS} returnTo="/settings/plugins?add=a%2Fb" />);
  expect(screen.getByText("or")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Continue with Google" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Continue with Acme ID" }));
  expect(auth.signInWithProvider).toHaveBeenCalledWith(
    "oidc",
    "/settings/plugins?add=a%2Fb",
    "/login?provider=oidc&redirect=%2Fsettings%2Fplugins%3Fadd%3Da%252Fb",
  );
});

test.each([
  ["account_not_linked", "This Google account isn't linked to Dispand. Sign in with your password, then link Google in Your profile."],
  ["signup_disabled", "This Google account isn't linked to Dispand. Sign in with your password, then link Google in Your profile."],
  ["unable_to_create_session", "You can't sign in to Dispand with this account."],
  ["two_factor_required", "Your account has two-factor sign-in on, so Google alone doesn't sign you in. Sign in with your password, then enter your code."],
  ["email_not_found", "Google didn't give Dispand an e-mail address for this account. Sign in with your e-mail address and password instead."],
  ["access_denied", "Signing in with Google didn't finish. Try again, or sign in with your password."],
  ["constructor", "Signing in with Google didn't finish. Try again, or sign in with your password."],
  ["__proto__", "Signing in with Google didn't finish. Try again, or sign in with your password."],
  ["something_new", "Signing in with Google didn't finish. Try again, or sign in with your password."],
])("a return with %s says so above the form, with the focus in the e-mail field", async (error, text) => {
  render(<SignInForm onSuccess={vi.fn()} providers={PROVIDERS} failed={{ provider: "google", error }} />);
  expect(screen.getByRole("alert").textContent).toBe(text);
  const email = screen.getByLabelText("Email");
  expect(document.activeElement).toBe(email);
  // The alert is there as the page loads, when a screen reader may not read it: the focused field says it too.
  expect(described(email)).toBe(text);
});

test("the Microsoft button says it takes a work or school account", () => {
  render(<SignInForm onSuccess={vi.fn()} providers={[{ id: "microsoft", name: "Microsoft" }, ...PROVIDERS]} />);
  expect(screen.getByRole("button", { name: "Continue with Microsoft Work or school account" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Continue with Google" })).toBeTruthy();
});

test("the e-mail field describes nothing without a provider's error", () => {
  render(<SignInForm onSuccess={vi.fn()} providers={PROVIDERS} />);
  expect(screen.getByLabelText("Email").getAttribute("aria-describedby")).toBeNull();
});

test.each([
  ["the provider is down", 404, "Signing in with Google didn't finish. Try again, or sign in with your password."],
  ["there are too many tries", 429, "Too many attempts. Wait a moment and try again."],
  ["the server can't be reached", 0, "Could not reach the server. Try again."],
])("a provider sign-in that can't start because %s says so", async (_, status, text) => {
  auth.signInWithProvider.mockRejectedValue(new AuthCallError(status));
  render(<SignInForm onSuccess={vi.fn()} providers={PROVIDERS} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Continue with Google" }));
  expect((await screen.findByRole("alert")).textContent).toBe(text);
});
