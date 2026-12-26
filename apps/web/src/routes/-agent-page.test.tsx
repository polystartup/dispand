// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

/** The agent's page, with `client` as earlier visits left it. */
function open(client = createQueryClient({ defaultOptions: { queries: { retry: false } } })) {
  fake.harnesses.list.mockResolvedValue([cliHarness()]);
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
  for (const read of [fake.skills.list, fake.tools.list, fake.tables.list, fake.agents.list, fake.agents.people, fake.agents.toolAsk, fake.plugins.list])
    read.mockResolvedValue([] as never);
  for (const read of [fake.agents.cliRules, fake.agents.nativePlugins]) read.mockResolvedValue([] as never);
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  return client;
}

test("the agent page opened again edits the agent as it is now, not as it was read before", async () => {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(orpc.agents.get.queryKey({ input: { id: "agent_1" } }), agentDetail({ id: "agent_1", systemPrompt: "Old" }));
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", systemPrompt: "New from Stem" }));
  open(client);
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("System prompt");
  expect(prompt.value).toBe("New from Stem");
  // A later read leaves what is being edited alone.
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", systemPrompt: "Newer" }));
  await act(() => client.invalidateQueries());
  expect(screen.getByLabelText("System prompt")).toBe(prompt);
});

test("the agent page opened again while its read fails edits nothing until a read succeeds, then keeps what is typed through a failed one", async () => {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(orpc.agents.get.queryKey({ input: { id: "agent_1" } }), agentDetail({ id: "agent_1", systemPrompt: "Old" }));
  fake.agents.get.mockRejectedValueOnce(new Error("offline"));
  open(client);
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load the agent.");
  expect(screen.queryByLabelText("System prompt")).toBeNull();
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", systemPrompt: "New from Stem" }));
  await act(() => client.invalidateQueries());
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("System prompt");
  expect(prompt.value).toBe("New from Stem");
  await userEvent.setup().type(prompt, " and mine");
  fake.agents.get.mockRejectedValue(new Error("offline"));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("System prompt").value).toBe("New from Stem and mine");
});

const plugin = { id: "plugin_1", name: "law-firm" };
const conflict = (field: string) => ({
  id: "c1",
  field,
  status: "open" as const,
  mine: "Mine",
  next: "Theirs",
  merged: null,
  reviewed: "r1",
  approvalId: null,
});

test("a field taken back to the plugin's value changes alone: the rest of what is typed stays, and is saved with it", async () => {
  const mine = agentDetail({ id: "agent_1", plugin, description: "Mine", systemPrompt: "Short.", bundles: ["data"], overridden: ["description", "bundles"] });
  fake.agents.get.mockResolvedValue(mine);
  fake.agents.update.mockResolvedValue(mine as never);
  fake.plugins.conflicts.mockResolvedValue([conflict("description")]);
  open();
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("System prompt"), " And long.");
  fake.plugins.resolveConflict.mockResolvedValue({ ok: true } as never);
  // Theirs to keep: nothing in the form moves.
  await user.type(screen.getByLabelText("Description"), " too");
  await user.click(await screen.findByRole("button", { name: "Keep mine" }));
  await waitFor(() => expect(fake.plugins.resolveConflict).toHaveBeenCalledTimes(1));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Description").value).toBe("Mine too");
  fake.agents.get.mockResolvedValue({ ...mine, description: "The plugin's", overridden: ["bundles"] } as never);
  await user.click(await screen.findByRole("button", { name: "Take the plugin's" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Description").value).toBe("The plugin's"));
  fake.plugins.resetOverride.mockResolvedValue({ overridden: [] });
  fake.agents.get.mockResolvedValue({ ...mine, description: "The plugin's", bundles: [], overridden: [] } as never);
  await user.click(screen.getByRole("button", { name: /^Reset .*Job.* to the plugin's$/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /^Reset / })).toBeNull());
  expect(screen.getByLabelText<HTMLTextAreaElement>("System prompt").value).toBe("Short. And long.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ description: "The plugin's", systemPrompt: "Short. And long.", bundles: [] });
});

test("no private copy is made of an agent while its form has changes that aren't saved, and the page says to save first", async () => {
  const clerk = agentDetail({ id: "agent_1", name: "Clerk" });
  fake.agents.get.mockResolvedValue(clerk);
  fake.agents.update.mockResolvedValue(clerk as never);
  open();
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
