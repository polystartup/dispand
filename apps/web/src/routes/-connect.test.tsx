// @vitest-environment jsdom
import type { ConnectView } from "@dispand/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../lib/i18n.ts";
import { ConnectPage } from "./connect/-consent.tsx";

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
function mount(view: ConnectView, answer: object = { url: "https://claude.ai/api/mcp/auth_callback?code=c&iss=x" }) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === "POST" ? answer : view));
  const assign = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("location", { ...window.location, assign });
  render(
    <I18nextProvider i18n={createI18n("en")}>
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
  expect(screen.queryByText(/Disconnect any time/)).toBeNull();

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
