// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";
import { cliHarness } from "../test/fixtures.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
  createFileRoute: () => (options: { component: () => unknown }) => ({
    options,
    useParams: () => ({ id: "agent_1" }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
}));
vi.mock("../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ workspaces: [], current: { workspaceId: "w", role: "member" } }) }));
const { Route } = await import("./_app.settings.agents.$id.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("no private copy is made of an agent while its form has changes that aren't saved, and the page says to save first", async () => {
  const agent = { id: "agent_1", name: "Clerk", description: "", harnessId: "harness_1", systemPrompt: "", bundles: [], dataTables: "all" };
  const lists = { skills: [], tools: [], consults: [], selfLearning: [], plugin: null, access: "workspace", ownerId: "ann" };
  fake.agents.get.mockResolvedValue({ ...agent, ...lists } as never);
  fake.agents.update.mockResolvedValue({ ...agent, ...lists } as never);
  fake.harnesses.list.mockResolvedValue([cliHarness({ id: "harness_1" })]);
  for (const read of [fake.harnesses.models, fake.skills.list, fake.tools.list, fake.tables.list, fake.agents.list, fake.agents.people, fake.plugins.list])
    read.mockResolvedValue([]);
  for (const read of [fake.agents.toolAsk, fake.agents.cliRules, fake.agents.nativePlugins]) read.mockResolvedValue([]);
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
  const Page = (Route as unknown as { options: { component: () => React.ReactNode } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const copy = await screen.findByRole<HTMLButtonElement>("button", { name: "Make a private copy" });
  const name = await screen.findByLabelText("Name");
  const hint = "Save your changes first.";
  const off = (is: boolean) =>
    waitFor(() => {
      expect(copy.disabled).toBe(is);
      expect(!!screen.queryByText(hint)).toBe(is);
    });
  await off(false);
  // Changed, put back, then changed and saved.
  await user.type(name, "s");
  await off(true);
  await user.type(name, "{Backspace}");
  await off(false);
  await user.type(name, "s");
  await off(true);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await off(false);
  expect(fake.agents.update).toHaveBeenCalledOnce();
  // What was saved is what the form starts from now.
  await user.type(name, "{Backspace}");
  await off(true);
});
