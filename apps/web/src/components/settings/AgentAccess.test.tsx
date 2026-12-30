// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentDetail, agentRow, cliHarness } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { children?: React.ReactNode; to: string; search?: Record<string, string>; target?: string; onClick?: () => void }) => (
    <a
      href={`${props.to}${props.search ? `?${new URLSearchParams(props.search)}` : ""}`}
      target={props.target}
      onClick={(e) => {
        e.preventDefault();
        props.onClick?.();
      }}
    >
      {props.children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { AgentEditor } = await import("./AgentEditor.tsx");
const { ClosedAgents } = await import("../agents/ClosedAgents.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

beforeEach(() => {
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
  fake.harnesses.list.mockResolvedValue([cliHarness({ id: "harness_1" })]);
  fake.harnesses.models.mockResolvedValue([]);
  for (const list of [
    fake.skills.list,
    fake.tools.list,
    fake.tables.list,
    fake.agents.people,
    fake.agents.toolAsk,
    fake.agents.cliRules,
    fake.agents.nativePlugins,
    fake.plugins.list,
  ])
    list.mockResolvedValue([] as never);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1" }), agentRow({ id: "agent_2", name: "Ledger", access: "private" })]);
  fake.access.set.mockResolvedValue({ version: "v2" });
  fake.access.get.mockResolvedValue({ version: "v0" } as never);
});

/** What the check of opening the agent says, with the version its save sends. */
const opening = (told: { memory: boolean; triggers: boolean }) =>
  fake.access.preview.mockResolvedValue({ items: [{ version: "v1", notes: { opening: told } }] } as never);

const show = (ui: React.ReactNode, language: "en" | "fr" = "en") => {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};
const edit = (given: object, language?: "en" | "fr") =>
  show(<AgentEditor agent={agentDetail({ id: "agent_1", name: "Clerk", ...given }) as never} />, language);
const choice = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });

test("a new agent is the workspace's unless its maker says Private, each option with what it means", async () => {
  fake.agents.create.mockResolvedValue(agentRow() as never);
  const user = show(<AgentEditor defaultHarnessId="harness_1" />);
  const group = await screen.findByRole("group", { name: "Who has access" });
  expect(choice("Workspace").checked).toBe(true);
  expect(within(group).getByText("Only you see, change and use this agent, its triggers and its Jobs.")).toBeTruthy();
  expect(within(group).getByText("Everyone in the workspace can see, change and use this agent.")).toBeTruthy();
  await user.click(choice("Private"));
  await user.type(screen.getByLabelText("Name"), "Notes");
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(fake.agents.create.mock.calls[0]?.[0]).toMatchObject({ name: "Notes", access: "private" }));
});

test.each([
  {
    language: "en" as const,
    keeps: "It keeps using the workspace's shared skills (writing): colleagues' changes to them still apply.",
    harness: "Changes to its harness by a manager also apply.",
  },
  {
    language: "fr" as const,
    keeps: "Il continue d’utiliser les compétences partagées de l’espace de travail (writing) : les modifications de vos collègues s’y appliquent toujours.",
    harness: "Les modifications de son harnais par un gestionnaire s’appliquent aussi.",
  },
])(
  "a new agent's Private option says what it still follows, naming the shared skills once some are picked: $language",
  async ({ language, keeps, harness }) => {
    fake.skills.list.mockResolvedValue([
      { packageId: "pkg_writing", name: "writing", description: "House style.", builtIn: false, plugin: null, skills: [], requiredTools: [] },
    ] as never);
    const user = show(<AgentEditor defaultHarnessId="harness_1" />, language);
    const group = await screen.findByRole("group", { name: language === "en" ? "Who has access" : "Qui y a accès" });
    expect(within(group).getByText(harness)).toBeTruthy();
    expect(within(group).queryByRole("link")).toBeNull();
    await user.click(await screen.findByRole("checkbox", { name: /writing/ }));
    const link = within(group).getByRole("link");
    expect(link.getAttribute("href")).toBe("/settings/skills?skill=pkg_writing");
    expect(group.textContent.replace(link.textContent ?? "", "writing")).toContain(`${keeps} ${harness}`);
  },
);

test("opening a private agent asks first, with what the workspace will read and what goes; Escape keeps it private", async () => {
  opening({ memory: true, triggers: true });
  const user = edit({ access: "private" });
  await user.click(await screen.findByRole("radio", { name: "Workspace" }));
  const dialog = await screen.findByRole("dialog", { name: "Open Clerk to the workspace?" });
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading")));
  expect(
    within(dialog).getByText(
      "Everyone in the workspace will see its instructions, skills and tools, can change them, and can use it. Its triggers and past Jobs stay private, but managers will see in Audit what it did while it was private, and a chat of yours that consulted it shows those consults to whoever you share it with.",
    ),
  ).toBeTruthy();
  expect(await within(dialog).findByText(/The workspace will also read what it has learned\./)).toBeTruthy();
  expect(within(dialog).getByRole("link", { name: "Look through and clear it first" }).getAttribute("href")).toContain("?tab=memory");
  expect(within(dialog).getByText("Colleagues' changes to it will apply to your private triggers too, with your accounts.")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(choice("Private").checked).toBe(true);
  expect(document.activeElement).toBe(choice("Private"));
  expect(fake.access.set).not.toHaveBeenCalled();

  await user.click(choice("Workspace"));
  await user.click(await screen.findByRole("button", { name: "Open to the workspace" }));
  await waitFor(() => expect(fake.access.set.mock.calls[0]?.[0]).toEqual({ kind: "agent", id: "agent_1", access: "workspace", grants: [], version: "v1" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // Apart from the form's other fields.
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("with nothing learned and no private trigger, the dialog says neither; Keep it private changes nothing, in French too", async () => {
  opening({ memory: false, triggers: false });
  const user = edit({ access: "private" }, "fr");
  await user.click(await screen.findByRole("radio", { name: "Espace de travail" }));
  const dialog = await screen.findByRole("dialog", { name: "Ouvrir Clerk à l’espace de travail ?" });
  await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Ouvrir à l’espace de travail" }).disabled).toBe(false));
  expect(within(dialog).queryByRole("link")).toBeNull();
  expect(within(dialog).queryByText(/vos déclencheurs privés/)).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Le garder privé" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.access.set).not.toHaveBeenCalled();
});

test("the arrow keys open nothing before the dialog is confirmed, and its owner is told in it why it couldn't be, in French too", async () => {
  opening({ memory: false, triggers: false });
  fake.access.set.mockRejectedValue(new Error("down"));
  const user = edit({ access: "private" }, "fr");
  (await screen.findByRole("radio", { name: "Privé" })).focus();
  await user.keyboard("{ArrowDown}");
  const dialog = await screen.findByRole("dialog", { name: "Ouvrir Clerk à l’espace de travail ?" });
  expect(fake.access.set).not.toHaveBeenCalled();
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Ouvrir à l’espace de travail" });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  await user.click(confirm);
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
});

test("a refused opening, as it consults a private agent, says so in the dialog, which stays", async () => {
  opening({ memory: false, triggers: false });
  fake.access.set.mockResolvedValue({
    refused: { people: { names: [], others: 0 }, missing: [], items: [], restricted: 1, fit: { access: "custom", grants: [] } },
  });
  const user = edit({ access: "private" });
  await user.click(await screen.findByRole("radio", { name: "Workspace" }));
  const dialog = await screen.findByRole("dialog", { name: "Open Clerk to the workspace?" });
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Open to the workspace" });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  await user.click(confirm);
  expect((await within(dialog).findByRole("alert")).textContent).toBe(
    "It consults a private agent that not everyone can open: open that agent too, or keep this one private.",
  );
});

test("the workspace's agent offers no way to make it private, and Stem says nothing of access", async () => {
  edit({});
  expect(await screen.findByText("Everyone in the workspace can see, change and use this agent.")).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "Private" })).toBeNull();
  cleanup();
  edit({ builtIn: "assistant" });
  await screen.findByLabelText("Name");
  expect(screen.queryByText("Who has access")).toBeNull();
});

test("who manages the workspace reads whose private agent is there and its cost, and may delete it; a member reads nothing", async () => {
  fake.agents.closed.mockResolvedValue([
    { id: "agent_9", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T12:00:00Z") },
    { id: "agent_8", owner: null, createdAt: new Date("2026-12-02T12:00:00Z") },
  ]);
  fake.spending.month.mockResolvedValue({
    byAgent: [{ agentId: "agent_9", name: "Private agent", spend: { estimatedMicros: 2_500_000, subscriptionMicros: 0 }, triggers: [] }],
    budgets: [{ scope: "agent", agentId: "agent_9", name: "Private agent", period: "month", limitMicros: 20_000_000, reached: true }],
    jobLimits: [{ scope: "agent", agentId: "agent_9", name: "Private agent", cents: 50, paused: 0 }],
  } as never);
  fake.agents.delete.mockResolvedValue(undefined as never);
  const user = show(<ClosedAgents />);
  expect(await screen.findByText("Private, Ann's")).toBeTruthy();
  expect(screen.getByText("Private, someone's")).toBeTruthy();
  expect(await screen.findByText(/\$2\.50/)).toBeTruthy();
  // Its limits, and nothing of what they hold.
  expect(screen.getByText("Made Dec 1, 2026 · Budget: $20 per month · Limit per Job: $0.50")).toBeTruthy();
  expect(screen.getByText("Made Dec 2, 2026")).toBeTruthy();
  expect(screen.queryByText("Private agent")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete Ann's private agent made Dec 1, 2026" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Ann's private agent made Dec 1, 2026?" });
  expect(fake.agents.delete).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.agents.delete.mock.calls[0]?.[0]).toEqual({ id: "agent_9" }));

  cleanup();
  fake.agents.closed.mockClear();
  workspace.role = "member";
  show(<ClosedAgents />);
  expect(fake.agents.closed).not.toHaveBeenCalled();
});

test("one person's several private agents are told apart by when each was made, on its row and in its confirmation, in French too", async () => {
  fake.agents.closed.mockResolvedValue([
    { id: "agent_9", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T12:00:00Z") },
    { id: "agent_7", owner: { name: "Ann" }, createdAt: new Date("2026-12-20T12:00:00Z") },
  ]);
  fake.spending.month.mockResolvedValue({ byAgent: [], budgets: [], jobLimits: [] } as never);
  const user = show(<ClosedAgents />, "fr");
  expect(await screen.findByText("Créé le 1er déc. 2026")).toBeTruthy();
  expect(screen.getByText("Créé le 20 déc. 2026")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Supprimer l’agent privé de Ann créé le 20 déc. 2026" }));
  expect(await screen.findByRole("dialog", { name: "Supprimer l’agent privé de Ann créé le 20 déc. 2026 ?" })).toBeTruthy();
});

test("a private agent's deletion that fails says why and keeps it; Cancel or Escape closes, and opened again, it asks afresh", async () => {
  fake.agents.closed.mockResolvedValue([{ id: "agent_9", owner: { name: "Ann" }, createdAt: new Date("2026-12-01T12:00:00Z") }]);
  fake.spending.month.mockResolvedValue({ byAgent: [], budgets: [], jobLimits: [] } as never);
  fake.agents.delete.mockRejectedValue(new Error("This agent doesn't exist"));
  const user = show(<ClosedAgents />);
  const open = async () => {
    await user.click(await screen.findByRole("button", { name: "Delete Ann's private agent made Dec 1, 2026" }));
    return screen.findByRole("dialog", { name: "Delete Ann's private agent made Dec 1, 2026?" });
  };

  let dialog = await open();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("This agent doesn't exist");
  expect(screen.getByText("Private, Ann's")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  dialog = await open();
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.agents.delete).toHaveBeenCalledTimes(1);
});
