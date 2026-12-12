// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { ComponentProps } from "react";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { SetupPart } = await import("./SetupPart.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.location.hash = "";
});

const gmail = toolRow({ id: "tool_gmail", name: "Gmail", auth: "oauth", oauthStatus: "authorize", signIn: "needed" });
const github = toolRow({ id: "tool_github", name: "GitHub", auth: "none", catalogId: "github", signIn: "needed" });
const steps = [
  { kind: "tool-settings" as const, toolId: github.id, name: "GitHub" },
  { kind: "tool-sign-in" as const, toolId: gmail.id, name: "Gmail" },
];

/** The card of conversation `run_1`, as the thread renders it, for a person with `role` in the workspace. */
function mount(role: "owner" | "member") {
  fake.tools.list.mockResolvedValue([gmail, github]);
  fake.tools.catalog.mockResolvedValue([
    { id: "github", name: "GitHub", kind: "http", settings: [{ key: "token", label: "Personal access token", help: "Its scopes." }] },
  ] as never);
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Acme", role }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SetupPart {...({ result: { kind: "setup", runId: "run_1" } } as unknown as ComponentProps<typeof SetupPart>)} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  return userEvent.setup();
}

test("SetupPart › shows the server's steps, and a sign-in leaves with the conversation it comes back to", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps, waiting: 1, ready: false });
  fake.tools.authorize.mockResolvedValue({ url: "#signed-in" });
  const user = mount("owner");
  expect(await screen.findByText("Software factory")).toBeTruthy();
  // Every step and waiting Question counts.
  expect(screen.getByRole("status").textContent).toBe("3 steps before it can run");
  expect(screen.getByText("Not ready")).toBeTruthy();
  expect(fake.tools.setupReadiness).toHaveBeenCalledWith({ runId: "run_1" }, expect.anything());
  expect(screen.getByText("1 Question waits for your answer in this conversation.")).toBeTruthy();

  // A manager enters the settings in place, masked, sent straight to the tool.
  expect(await screen.findByRole("heading", { name: "GitHub needs its settings" })).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("Personal access token").type).toBe("password");
  expect(screen.getByText("Sent straight to the tool: the agent never sees it.")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Sign in to Gmail" }));
  expect(fake.tools.authorize).toHaveBeenCalledWith({ id: "tool_gmail", runId: "run_1" }, expect.anything());
  await waitFor(() => expect(window.location.hash).toBe("#signed-in"));
});

test("SetupPart › a member signs in, and is told a manager finishes the settings; a ready setup says so", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: null, steps, waiting: 0, ready: false });
  mount("member");
  expect(await screen.findByText("GitHub needs its settings. A workspace manager finishes this.")).toBeTruthy();
  expect(screen.queryByLabelText("Personal access token")).toBeNull();
  expect(screen.getByRole("button", { name: "Sign in to Gmail" })).toBeTruthy();
  expect(screen.getByText("Your setup")).toBeTruthy();
  cleanup();

  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps: [], waiting: 0, ready: true });
  mount("member");
  expect(await screen.findByText("Ready to run")).toBeTruthy();
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
