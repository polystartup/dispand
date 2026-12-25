// @vitest-environment jsdom
import type { ConnectView } from "@dispand/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createI18n } from "../lib/i18n.ts";
import { ConnectPage } from "./connect/-consent.tsx";

let mine: { organizationId: string; workspaceId: string; name: string; role: "owner" | "manager" | "member" | "reader" }[] = [];
vi.mock("../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ workspaces: mine, current: mine[0] }) }));
const invalidate = vi.fn(async () => {});
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ invalidate }) }));
// The form's own sign-in is tested with it: here only what the page does once the person is signed in.
vi.mock("../components/auth/SignInForm.tsx", () => ({
  SignInForm: ({ onSuccess }: { onSuccess: () => Promise<void> }) => <button onClick={() => void onSuccess()}>Sign in</button>,
}));
const HANDLE = "h".repeat(22);
const ready = (over: Partial<Extract<ConnectView, { state: "ready" }>> = {}): ConnectView => ({
  state: "ready",
  client: "Claude",
  known: true,
  redirectHost: "claude.ai",
  loopback: false,
  workspaces: [{ workspaceId: "ws_1", name: "Operations", manages: true, hasModel: true, managers: [] }],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The page for `view`, its press answered with `answer`; returns the fetch and the browser's navigation. */
function mount(view: ConnectView, answer: object = { url: "https://claude.ai/api/mcp/auth_callback?code=c&iss=x" }, language: "en" | "fr" = "en") {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === "POST" ? answer : view));
  const assign = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("location", { ...window.location, assign });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient()}>
        <ConnectPage handle={HANDLE} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { fetch, assign };
}

test("Claude's consent names it, warns against a channel connector, and Connect posts the chosen workspace and follows the answer", async () => {
  const { fetch, assign } = mount(ready());
  expect(await screen.findByRole("heading", { name: "Connect Claude to Dispand?" })).toBeTruthy();
  expect(screen.getByText("Claude. It will send you back to claude.ai.")).toBeTruthy();
  expect(screen.getByText(/Don't attach it as a channel connector in Claude Tag/)).toBeTruthy();
  expect(screen.getByText(/What Claude reads goes to Anthropic, under its terms/)).toBeTruthy();
  expect(screen.getByText("Disconnect any time in Connected apps.")).toBeTruthy();

  const connect = screen.getByRole<HTMLButtonElement>("button", { name: "Connect" });
  await waitFor(() => expect(connect.disabled).toBe(false));
  fireEvent.click(connect);
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?code=c&iss=x"));
  expect(fetch).toHaveBeenLastCalledWith(
    `/connect/request/${HANDLE}`,
    expect.objectContaining({ method: "POST", body: JSON.stringify({ workspaceId: "ws_1" }) }),
  );
});

test("a client Dispand doesn't know is shown by its host, its own name only quoted, with no channel line", async () => {
  mount(ready({ client: "tool.example", calls: "Claude", known: false, redirectHost: "127.0.0.1:4000", loopback: true }));
  expect(await screen.findByRole("heading", { name: "Connect tool.example to Dispand?" })).toBeTruthy();
  expect(screen.getByText("tool.example, which calls itself “Claude”. It will send you back to 127.0.0.1:4000.")).toBeTruthy();
  expect(screen.getByText(/any program there can claim to be tool.example/)).toBeTruthy();
  expect(screen.getByText(/goes to whoever runs tool.example/)).toBeTruthy();
  expect(screen.queryByText(/Claude Tag/)).toBeNull();
});

test("Cancel posts the refusal; without a model, a member is told whom to ask and Connect stays off", async () => {
  const { fetch } = mount(ready({ workspaces: [{ workspaceId: "ws_1", name: "Operations", manages: false, hasModel: false, managers: ["Ada", "Bo"] }] }));
  expect(await screen.findByText("A workspace manager adds the AI model first. Ask Ada and Bo.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Connect" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(fetch).toHaveBeenLastCalledWith(`/connect/request/${HANDLE}`, expect.objectContaining({ body: JSON.stringify({ cancel: true }) })),
  );
});

test("a manager without a model is asked to add one; signed out, the page signs in for the client; a lost request says to start again", async () => {
  mount(ready({ workspaces: [{ workspaceId: "ws_1", name: "Operations", manages: true, hasModel: false, managers: [] }] }));
  expect(await screen.findByText("Add the AI model this workspace's agents will use, then connect.")).toBeTruthy();
  cleanup();
  mount({ state: "signIn", client: "Claude" });
  expect(await screen.findByRole("heading", { name: "Sign in to connect Claude" })).toBeTruthy();
  cleanup();
  mount({ state: "lost" });
  expect(await screen.findByText("You're all set. Go back to your chat and press Connect again.")).toBeTruthy();
});

test("a refused request goes back to the client at once; a broken one says to start again in it", async () => {
  const { assign } = mount({ state: "refused", url: "https://claude.ai/api/mcp/auth_callback?error=invalid_scope&iss=x" });
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?error=invalid_scope&iss=x"));
  cleanup();
  mount({ state: "broken", client: "Claude" });
  expect(await screen.findByText("This connection request can't be used. Go back to Claude and press Connect again.")).toBeTruthy();
});

test("a press refused for its workspace says so, a held one with its sentence; one already used reads the request again; no workspace leaves Connect off", async () => {
  mount(ready(), { refused: "workspace" });
  const connect = await screen.findByRole<HTMLButtonElement>("button", { name: "Connect" });
  await waitFor(() => expect(connect.disabled).toBe(false));
  fireEvent.click(connect);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("That didn't work. Try again.")).toBeTruthy();
  cleanup();

  mount(ready(), { refused: "held" });
  const held = await screen.findByRole<HTMLButtonElement>("button", { name: "Connect" });
  await waitFor(() => expect(held.disabled).toBe(false));
  fireEvent.click(held);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "is being moved. Work starts again in a few minutes. You can read everything, but not change anything.",
  );
  cleanup();

  const used = mount(ready(), { refused: "used" });
  const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Connect" });
  await waitFor(() => expect(again.disabled).toBe(false));
  fireEvent.click(again);
  await waitFor(() => expect(used.fetch.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
  cleanup();

  mount(ready({ client: "tool.example", known: false, workspaces: [] }));
  expect(
    await screen.findByText("You can't open any workspace yet. Ask a workspace manager to invite you, then press Connect again in tool.example."),
  ).toBeTruthy();
  expect(screen.getByText("tool.example. It will send you back to claude.ai.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Connect" }).disabled).toBe(true);
});

test.each([
  { language: "en", cancel: "Cancel", sentence: "Your role is Read-only, so you can’t connect AI apps. Ask the organization owner to change your role." },
  {
    language: "fr",
    cancel: "Annuler",
    sentence:
      "Votre rôle est Lecture seule : vous ne pouvez pas connecter d’applications d’IA. Demandez au propriétaire de l’organisation de changer votre rôle.",
  },
] as const)("a $language Read-only person is told why they can't connect, and Cancel still answers the app", async ({ language, cancel, sentence }) => {
  mine = [{ organizationId: "o", workspaceId: "ws_1", name: "Operations", role: "reader" }];
  onTestFinished(() => void (mine = []));
  const { fetch, assign } = mount(ready({ workspaces: [] }), { url: "https://claude.ai/api/mcp/auth_callback?error=access_denied" }, language);
  expect(await screen.findByText(sentence)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: cancel }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?error=access_denied"));
  expect(fetch).toHaveBeenLastCalledWith(`/connect/request/${HANDLE}`, expect.objectContaining({ body: JSON.stringify({ cancel: true }) }));
});

test("signing in on the page reads the person's workspaces again before the request", async () => {
  const order: string[] = [];
  invalidate.mockImplementationOnce(async () => void order.push("workspaces"));
  const { fetch } = mount({ state: "signIn", client: "Claude" });
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(invalidate).toHaveBeenCalledOnce();
  expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[1]!);
});
