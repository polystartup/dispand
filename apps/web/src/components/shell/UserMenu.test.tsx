// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
}));
vi.mock("../../lib/auth-call.ts", () => ({ signOut: vi.fn(async () => null), saveLanguage: vi.fn(), saveLastWorkspace: vi.fn(async () => null) }));
vi.mock("../../lib/push.ts", () => ({ unsubscribeDevice: vi.fn(async () => undefined) }));
vi.mock("./ProfileDialog.tsx", () => ({ ProfileDialog: () => null }));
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

test("UserMenu › signing out first saves the workspace the person leaves from, and signs out even when that fails", async () => {
  const { saveLastWorkspace, signOut } = await import("../../lib/auth-call.ts");
  vi.mocked(signOut).mockClear();
  vi.mocked(saveLastWorkspace).mockImplementationOnce(async (id) => {
    expect([id, vi.mocked(signOut).mock.calls.length]).toEqual(["ws_b", 0]);
    throw new Error("offline");
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UserMenu
        user={{ name: "Ada", email: "ada@example.com", language: null }}
        workspace={{ organizationId: "org_b", workspaceId: "ws_b", name: "Beta", role: "member" }}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Account menu/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce());
  expect(saveLastWorkspace).toHaveBeenCalledOnce();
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
