// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { runnerRow } from "../test/fixtures.ts";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({}), useNavigate: () => vi.fn() }),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/settings/agents/new">{children}</a>,
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.settings.harnesses.index.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** Creates a Claude Code harness on a container runner holding these keys, and gives the banner's text. */
async function created(modelKeys: ("anthropic" | "openai")[]) {
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.models.mockResolvedValue([]);
  fake.harnesses.create.mockResolvedValue({
    id: "harness_new",
    access: "workspace",
    mine: true,
    paused: false,
    type: "cli",
    name: "Claude",
    kind: "claude-code",
    runnerId: "runner_1",
    permissionMode: "default",
  });
  fake.runners.list.mockResolvedValue([{ ...runnerRow(), clis: { sandboxed: true, claude: "2.1.248", modelKeys } }]);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "manager", permissions: permissionsAt("manager") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New harness" }));
  await user.click(screen.getByRole("button", { name: /^CLI/ }));
  await user.type(screen.getByLabelText("Name"), "Claude");
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  await user.click(await screen.findByRole("option", { name: /Workstation/ }));
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  return (await screen.findByRole("status")).textContent;
}

test("a new harness on a container runner without its provider's key is saved, not ready: the banner gives the command", async () => {
  const banner = await created(["openai"]);
  expect(banner).toContain("Claude is saved.");
  expect(banner).toContain("sudo docker exec -it dispand-runner dispand-runner model-key anthropic && sudo docker restart dispand-runner");
  expect(banner).not.toContain("ready");
});

test("with the key, it is ready", async () => {
  expect(await created(["anthropic"])).toContain("Claude is ready.");
});
