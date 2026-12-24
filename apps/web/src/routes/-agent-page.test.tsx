// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import "../test/jsdom-shims.ts";
import { orpc } from "../lib/api.ts";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { agentDetail, cliHarness } = await import("../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ id: "agent_1" }), useSearch: () => ({}), useNavigate: () => vi.fn() }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock("../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner" } }),
}));
const { Route } = await import("./_app.settings.agents.$id.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("the agent page opened again edits the agent as it is now, not as it was read before", async () => {
  fake.harnesses.list.mockResolvedValue([cliHarness()]);
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
  for (const read of [fake.skills.list, fake.tools.list, fake.tables.list, fake.agents.list, fake.agents.people, fake.agents.toolAsk])
    read.mockResolvedValue([] as never);
  for (const read of [fake.agents.cliRules, fake.agents.nativePlugins, fake.plugins.list]) read.mockResolvedValue([] as never);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(orpc.agents.get.queryKey({ input: { id: "agent_1" } }), agentDetail({ id: "agent_1", systemPrompt: "Old" }));
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", systemPrompt: "New from Stem" }));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("System prompt");
  expect(prompt.value).toBe("New from Stem");
  // A later read leaves what is being edited alone.
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", systemPrompt: "Newer" }));
  await act(() => client.invalidateQueries());
  expect(screen.getByLabelText("System prompt")).toBe(prompt);
});
