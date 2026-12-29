// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
  useRouterState: () => "/",
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("../../lib/auth-call.ts", async (original) => ({
  ...(await original<typeof import("../../lib/auth-call.ts")>()),
  signOut: vi.fn(async () => null),
  saveLanguage: vi.fn(),
  saveLastWorkspace: vi.fn(async () => null),
  twoFactorState: vi.fn(async () => ({ on: false, email: "ada@example.com" })),
}));
vi.mock("../../lib/push.ts", () => ({ unsubscribeDevice: vi.fn(async () => undefined) }));
const { UserMenu } = await import("./UserMenu.tsx");

afterEach(cleanup);

test("UserMenu › signing out forgets every cached answer, so the next person on this page reads none", async () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["profile", "get"], { description: "Billing" });
  render(
    <QueryClientProvider client={queryClient}>
      <UserMenu user={{ name: "Ada", email: "ada@example.com", language: null }} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  await vi.waitFor(() => expect(queryClient.getQueryCache().getAll()).toEqual([]));
});

test("UserMenu › signing out names the workspace the person leaves from, for the server to save as the session ends", async () => {
  const { saveLastWorkspace, signOut } = await import("../../lib/auth-call.ts");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UserMenu
        user={{ name: "Ada", email: "ada@example.com", language: null }}
        workspace={{ organizationId: "org_b", workspaceId: "ws_b", name: "Beta", role: "member", permissions: [] }}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  await vi.waitFor(() => expect(signOut).toHaveBeenCalledWith("ws_b"));
  // No save of its own: another window's could land between it and the sign-out.
  expect(saveLastWorkspace).not.toHaveBeenCalled();
});

test("a Read-only person's menu leads to Connected apps, where their access tokens are, and to no other workspace page", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UserMenu
        user={{ name: "Ada", email: "ada@example.com", language: null }}
        workspace={{ organizationId: "org_b", workspaceId: "ws_b", name: "Beta", role: "reader", permissions: [] }}
        onNavigate={() => {}}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  const links = (await screen.findAllByRole("menuitem")).flatMap((item) => (item.getAttribute("href") ? [item.getAttribute("href")] : []));
  expect(links).toEqual(["/profile", "/settings/connected-apps"]);
});

test("the language icon opens the choices from the keyboard and keeps a save error visible", async () => {
  const { saveLanguage } = await import("../../lib/auth-call.ts");
  vi.mocked(saveLanguage).mockRejectedValueOnce(new Error("offline"));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UserMenu user={{ name: "Ada", email: "ada@example.com", language: null }} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  const language = screen.getByRole("menuitem", { name: "Language (Browser's language)" });
  expect(screen.queryByRole("menuitemradio")).toBeNull();
  language.focus();
  await user.keyboard("{ArrowRight}");
  expect((await screen.findByRole("menuitemradio", { name: "Browser's language" })).getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByRole("menuitemradio", { name: "Français" }));
  expect(saveLanguage).toHaveBeenCalledWith("fr");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save the language. Try again.");
});

test("the theme chosen in the menu applies and is saved", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UserMenu user={{ name: "Ada", email: "ada@example.com", language: null }} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  screen.getByRole("menuitem", { name: "Theme (System)" }).focus();
  await user.keyboard("{ArrowRight}");
  await user.click(await screen.findByRole("menuitemradio", { name: "Dark" }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("dispand-theme")).toBe("dark");
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

test("UserMenu › with no workspace to show a page in, Your profile opens as a dialog with the description and the password", async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <UserMenu user={{ name: "Ada", email: "ada@example.com", language: null }} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Your profile" }));
  const dialog = await screen.findByRole("dialog", { name: "Your profile" });
  expect(within(dialog).getByRole("textbox", { name: "Profile description" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Change password" })).toBeTruthy();
  expect(within(dialog).queryByRole("region", { name: "Notifications" })).toBeNull();
});
