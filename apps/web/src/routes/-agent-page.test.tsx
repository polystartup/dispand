// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import "../test/jsdom-shims.ts";
import { orpc } from "../lib/api.ts";
import { createQueryClient } from "../lib/query-client.ts";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { agentDetail, cliHarness } = await import("../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ id: "agent_1" }), useSearch: () => ({}), useNavigate: () => vi.fn() }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock("../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner", permissions: permissionsAt("owner") } }),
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

test("an agent of a template edits its additional instructions only, and once unlinked, the page says its instructions are its own", async () => {
  const linked = agentDetail({ id: "agent_1", name: "Intake FR", template: "Intake", plugin: { id: "plugin_1", name: "law-firm" } as never });
  fake.agents.get.mockResolvedValue(linked);
  fake.agents.unlink.mockResolvedValue({ ok: true } as never);
  open();
  const extra = await screen.findByLabelText<HTMLTextAreaElement>("Additional instructions");
  await userEvent.type(extra, "Answer in French.");
  expect(extra.value).toBe("Answer in French.");
  fake.agents.get.mockResolvedValue(agentDetail({ id: "agent_1", name: "Intake FR" }));
  await userEvent.clear(extra);
  await userEvent.click(screen.getByRole("button", { name: "Unlink from law-firm" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Unlink from law-firm" }));
  expect(await screen.findByText("Intake FR is unlinked from law-firm. Its instructions are yours to edit.")).toBeTruthy();
});
