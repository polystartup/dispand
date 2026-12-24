// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({
    options,
    useSearch: () => ({}),
    useRouteContext: () => ({ auth: { enrollsAccounts: true } }),
  }),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  redirect: vi.fn(),
  useNavigate: () => vi.fn(),
}));
vi.mock("../lib/api.ts", () => ({ api: {} }));
const { createI18n } = await import("../lib/i18n.ts");
const { noteProviderSignIn } = await import("../lib/sign-out-channel.ts");
const { Route: Login } = await import("./login.tsx");
const { Route: Setup } = await import("./setup.tsx");

afterEach(cleanup);

test("sign-in is in French", () => {
  const Page = (Login as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Page />
    </I18nextProvider>,
  );
  expect(screen.getByRole("heading", { name: "Connexion" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "Dispand" })).toBeTruthy();
  expect(screen.queryByAltText("")).toBeNull();
  expect(screen.getByLabelText("Mot de passe")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Mot de passe oublié ?" }).getAttribute("href")).toBe("/reset-password");
});

test("opening the sign-in page forgets a provider sign-in left at the provider", () => {
  noteProviderSignIn();
  expect(sessionStorage).toHaveLength(1);
  const Page = (Login as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(<Page />);
  expect(sessionStorage).toHaveLength(0);
});

test("first setup is in French, describes the code and keeps optional names when collapsed", async () => {
  const user = userEvent.setup();
  const Page = (Setup as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Page />
    </I18nextProvider>,
  );
  expect(screen.getByRole("heading", { name: "Bienvenue sur Dispand" })).toBeTruthy();
  expect(screen.getByLabelText("Code d’installation")).toBeTruthy();
  expect(screen.getByText(/DISPAND_SETUP_CODE/)).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "Code d’installation", description: /DISPAND_SETUP_CODE/ })).toBeTruthy();
  const names = screen.getByText("Organisation et espace de travail");
  expect(names.closest("details")?.open).toBe(false);
  await user.click(names);
  await user.type(screen.getByLabelText("Organisation (facultatif)"), "Acme");
  await user.type(screen.getByLabelText("Espace de travail (facultatif)"), "Support");
  await user.click(names);
  const data = new FormData(screen.getByRole<HTMLButtonElement>("button", { name: "Créer le compte" }).form!);
  expect(data.get("organizationName")).toBe("Acme");
  expect(data.get("workspaceName")).toBe("Support");
});
