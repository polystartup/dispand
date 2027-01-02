// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { agentRow, cloudHarness, runnerRow, toolRow } = await import("../test/fixtures.ts");
const workspace = { role: "owner" };
vi.mock("../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({ options, useSearch: () => ({}), useNavigate: () => vi.fn() }),
  Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as string}</a>,
  useNavigate: () => vi.fn(),
  useRouter: () => null,
}));
const { createI18n } = await import("../lib/i18n.ts");
const { Route: Data } = await import("./_app.settings.data.index.tsx");
const { Route: Agents } = await import("./_app.settings.agents.index.tsx");
const { Route: Harnesses } = await import("./_app.settings.harnesses.index.tsx");
const { Route: Tools } = await import("./_app.settings.tools.tsx");
const { Route: Workflows } = await import("./_app.settings.workflows.index.tsx");
const { Route: Runners } = await import("./_app.settings.harnesses.runners.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "owner";
});

function show(Route: unknown, language: "en" | "fr" = "fr") {
  const Page = (Route as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("the Data list is in French", async () => {
  fake.tables.list.mockResolvedValue([]);
  show(Data);
  expect(await screen.findByText("Aucune table pour l’instant")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Données" })).toBeTruthy();
});

test("the Agents list is in French", async () => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "a1", name: "Stem", builtIn: "assistant", harnessId: "h1" })]);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h1", name: "Claude Code" })]);
  show(Agents);
  expect(await screen.findByText("Stem")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Agents" })).toBeTruthy();
  expect(screen.getByText("Nouvel agent")).toBeTruthy();
});

// The end-to-end specs share one app, so they can't assert an empty list: these do.
test("each list says what to do first when it is empty", async () => {
  fake.agents.list.mockResolvedValue([]);
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  fake.tools.list.mockResolvedValue([]);
  fake.workflows.list.mockResolvedValue([]);
  for (const [Route, title] of [
    [Agents, "No agent yet"],
    [Harnesses, "No harness yet"],
    [Tools, "No tool yet"],
    [Workflows, "No workflow yet"],
  ] as const) {
    show(Route, "en");
    expect(await screen.findByText(title)).toBeTruthy();
    cleanup();
  }
  show(Agents, "en");
  expect(await screen.findByText("Add a harness first")).toBeTruthy();
});

test("a private tool is listed to a manager, and to everyone while its server has no shared one", async () => {
  const oauth = { auth: "oauth", oauthStatus: "authorize", catalogId: "gmail" } as const;
  const shared = toolRow({ ...oauth, id: "t_shared", name: "Gmail" });
  const own = toolRow({ ...oauth, id: "t_own", name: "Gmail (private)", signInMode: "private" });
  const other = toolRow({ id: "t_other", name: "Wiki" });
  const names = async (role: string, tools: (typeof own)[]) => {
    workspace.role = role;
    fake.tools.list.mockResolvedValue(tools);
    show(Tools, "en");
    await screen.findByText("Wiki");
    const seen = tools.filter((t) => screen.queryByText(t.name)).map((t) => t.id);
    // Its Refresh asks first, on its page.
    expect(screen.queryByRole("button", { name: "Refresh Gmail (private)" })).toBeNull();
    cleanup();
    return seen;
  };
  expect(await names("manager", [shared, own, other])).toEqual(["t_shared", "t_own", "t_other"]);
  expect(await names("member", [shared, own, other])).toEqual(["t_shared", "t_other"]);
  expect(await names("member", [own, other])).toEqual(["t_own", "t_other"]);
});

test("Harnesses no longer hold the checkpoint: it moved to Spending", async () => {
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h1", name: "Claude API" })]);
  fake.runners.list.mockResolvedValue([]);
  fake.harnesses.limits.mockResolvedValue([
    {
      id: "h1",
      name: "Claude API",
      type: "cloud",
      kind: "anthropic",
      model: "model-1",
      runner: null,
      maxWorking: 5,
      working: 0,
      queued: 0,
      access: "workspace",
      mine: false,
    },
  ]);
  fake.workspace.checkpoint.mockResolvedValue({ checkpoint: 100 });
  show(Harnesses, "en");
  expect(await screen.findByText("At most at once")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Checkpoint" })).toBeNull();
  expect(screen.queryByLabelText("Ask every")).toBeNull();
});

test("the grouped sections link to the original plugin, tool, skill and memory routes", () => {
  show(Tools);
  for (const [label, url] of [
    ["Découvrir", "/settings/plugins"],
    ["Installés", "/settings/plugins/installed"],
    ["Outils", "/settings/tools"],
    ["Compétences", "/settings/skills"],
  ]) {
    expect(screen.getByRole("link", { name: label }).getAttribute("href")).toBe(url);
  }
  cleanup();
  show(Data);
  expect(screen.getByRole("link", { name: "Tables" }).getAttribute("href")).toBe("/settings/data");
  expect(screen.getByRole("link", { name: "Mémoire" }).getAttribute("href")).toBe("/settings/memory");
});

test("the Workflows list marks a Private workflow, as the Agents list does", async () => {
  const row = { version: 1, updatedAt: new Date("2026-12-01T10:00:00Z") };
  fake.workflows.list.mockResolvedValue([
    { ...row, id: "wf_1", name: "Month-end close", access: "private" },
    { ...row, id: "wf_2", name: "Onboarding", access: "workspace" },
  ]);
  show(Workflows, "en");
  const mine = (await screen.findByText("Month-end close")).closest("a")!;
  expect(within(mine).getByText("Private")).toBeTruthy();
  expect(within(screen.getByText("Onboarding").closest("a")!).queryByText("Private")).toBeNull();
});

test("the Runners list tells each runner's access, a paused one, and who registered one to a manager; and says what holding a machine means", async () => {
  fake.runners.list.mockResolvedValue([
    runnerRow({ id: "r1", name: "Shared box" }),
    { ...runnerRow({ id: "r2", name: "Pat's laptop" }), access: "private" as const, paused: true, owner: { name: "Pat" } },
  ]);
  fake.runners.subscriptions.mockResolvedValue([]);
  show(Runners, "en");
  expect(await screen.findByText("Shared box")).toBeTruthy();
  expect(screen.getByText("Workspace")).toBeTruthy();
  expect(screen.getByText("Private")).toBeTruthy();
  expect(screen.getByText("Paused")).toBeTruthy();
  expect(screen.getByText(/Registered by Pat/)).toBeTruthy();
  expect(screen.getByText(/Whoever holds a runner’s machine can read everything that runs on it/)).toBeTruthy();
  cleanup();
  show(Runners, "fr");
  expect(await screen.findByText("Privé")).toBeTruthy();
  expect(screen.getByText("En pause")).toBeTruthy();
});

test("the Harnesses list tells each one's access, a paused one, and who added one to a manager; a member adds their own, a Read-only person none", async () => {
  fake.harnesses.list.mockResolvedValue([
    cloudHarness({ id: "h1", name: "Team key" }),
    cloudHarness({ id: "h2", name: "Pat's key", access: "private", paused: true, owner: { name: "Pat" } }),
  ]);
  fake.runners.list.mockResolvedValue([]);
  fake.harnesses.limits.mockResolvedValue([]);
  show(Harnesses, "en");
  expect(await screen.findByText("Team key")).toBeTruthy();
  expect(screen.getByText("Workspace")).toBeTruthy();
  expect(screen.getByText("Private")).toBeTruthy();
  expect(screen.getByText("Paused")).toBeTruthy();
  expect(screen.getByText(/Added by Pat/)).toBeTruthy();
  expect(screen.getByText(/A Private harness serves only its owner's own work/)).toBeTruthy();
  for (const [role, adds] of [
    ["member", true],
    ["reader", false],
  ] as const) {
    cleanup();
    workspace.role = role;
    show(Harnesses, "fr");
    expect(await screen.findByText("Team key")).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: /Nouveau/ })).toBe(adds);
  }
  workspace.role = "owner";
});

test("the Workflows list marks a Custom workflow as such", async () => {
  const row = { version: 1, updatedAt: new Date("2026-12-01T10:00:00Z") };
  fake.workflows.list.mockResolvedValue([{ ...row, id: "wf_3", name: "Payroll", access: "custom" }]);
  show(Workflows, "en");
  expect(within((await screen.findByText("Payroll")).closest("a")!).getByText("Custom")).toBeTruthy();
});
