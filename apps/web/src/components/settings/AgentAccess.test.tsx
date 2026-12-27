// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";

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
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role } }),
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
  fake.agents.setAccess.mockResolvedValue({ ok: true });
});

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
  fake.agents.opening.mockResolvedValue({ memory: true, waiting: 2, triggers: true });
  const user = edit({ access: "private", yours: true });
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
  expect(within(dialog).getByText("2 waiting requests will be dropped.")).toBeTruthy();
  expect(within(dialog).getByText("Colleagues' changes to it will apply to your private triggers too, with your accounts.")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(choice("Private").checked).toBe(true);
  expect(document.activeElement).toBe(choice("Private"));
  expect(fake.agents.setAccess).not.toHaveBeenCalled();

  await user.click(choice("Workspace"));
  await user.click(await screen.findByRole("button", { name: "Open to the workspace" }));
  await waitFor(() => expect(fake.agents.setAccess.mock.calls[0]?.[0]).toEqual({ id: "agent_1", access: "workspace" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // Apart from the form's other fields.
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("with nothing learned and nothing waiting, the dialog says neither; Keep it private changes nothing, in French too", async () => {
  fake.agents.opening.mockResolvedValue({ memory: false, waiting: 0, triggers: false });
  const user = edit({ access: "private", yours: true }, "fr");
  await user.click(await screen.findByRole("radio", { name: "Espace de travail" }));
  const dialog = await screen.findByRole("dialog", { name: "Ouvrir Clerk à l’espace de travail ?" });
  await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Ouvrir à l’espace de travail" }).disabled).toBe(false));
  expect(within(dialog).queryByRole("link")).toBeNull();
  expect(within(dialog).queryByText(/demande/)).toBeNull();
  expect(within(dialog).queryByText(/vos déclencheurs privés/)).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Le garder privé" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.agents.setAccess).not.toHaveBeenCalled();
});

test("making an agent private asks first, however it is chosen: the Up arrow applies nothing, and Escape keeps it open", async () => {
  const user = edit({ yours: true });
  (await screen.findByRole("radio", { name: "Workspace" })).focus();
  await user.keyboard("{ArrowUp}");
  const dialog = await screen.findByRole("dialog", { name: "Make Clerk private?" });
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading")));
  expect(
    within(dialog).getByText("Only you will see, change and use it. Colleagues' consults end, their triggers on it stop, and it leaves its plugin."),
  ).toBeTruthy();
  expect(fake.agents.opening).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(choice("Workspace").checked).toBe(true);
  expect(document.activeElement).toBe(choice("Workspace"));
  await user.click(choice("Private"));
  await user.click(await screen.findByRole("button", { name: "Keep it open" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.agents.setAccess).not.toHaveBeenCalled();

  await user.click(choice("Private"));
  await user.click(await screen.findByRole("button", { name: "Make it private" }));
  await waitFor(() => expect(fake.agents.setAccess.mock.calls[0]?.[0]).toEqual({ id: "agent_1", access: "private" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test.each([
  {
    language: "en" as const,
    radio: "Private",
    keeps: "It keeps using the workspace's shared skills (brief, mail & notes, and triage): colleagues' changes to them still apply.",
    harness: "Changes to its harness by a manager also apply.",
    newTab: " (opens in a new tab)",
  },
  {
    language: "fr" as const,
    radio: "Privé",
    keeps:
      "Il continue d’utiliser les compétences partagées de l’espace de travail (brief, mail & notes et triage) : les modifications de vos collègues s’y appliquent toujours.",
    harness: "Les modifications de son harnais par un gestionnaire s’appliquent aussi.",
    newTab: " (s’ouvre dans un nouvel onglet)",
  },
])(
  "making an agent private says what it still follows, each shared skill it uses a link to it: $language",
  async ({ language, radio, keeps, harness, newTab }) => {
    const names = ["brief", "mail & notes", "triage"];
    const user = edit({ yours: true, skills: names.map((name, i) => ({ packageId: `pkg_${i}`, name })) }, language);
    await user.click(await screen.findByRole("radio", { name: radio }));
    const dialog = await screen.findByRole("dialog");
    const links = within(dialog).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target")])).toEqual(
      names.map((name, i) => [name + newTab, `/settings/skills?skill=pkg_${i}`, "_blank"]),
    );
    expect(dialog.textContent.replaceAll(newTab, "")).toContain(`${keeps} ${harness}`);

    cleanup();
    // With no skill, its harness alone.
    const again = edit({ yours: true }, language);
    await again.click(await screen.findByRole("radio", { name: radio }));
    const bare = await screen.findByRole("dialog");
    expect(within(bare).getByText(harness)).toBeTruthy();
    expect(within(bare).queryByRole("link")).toBeNull();
  },
);

test("its owner is told in the dialog why it can't be made private, in French too", async () => {
  fake.agents.setAccess.mockRejectedValue(Object.assign(new Error("A workflow uses this agent."), { code: "CONFLICT" }));
  const user = edit({ yours: true }, "fr");
  await user.click(await screen.findByRole("radio", { name: "Privé" }));
  const dialog = await screen.findByRole("dialog", { name: "Rendre Clerk privé ?" });
  expect(within(dialog).getByRole("button", { name: "Le laisser ouvert" })).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Le rendre privé" }));
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Le laisser ouvert" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(choice("Espace de travail").checked).toBe(true);
});

test("nobody else chooses, and Stem has no choice", async () => {
  edit({ yours: false });
  expect((await screen.findByRole<HTMLInputElement>("radio", { name: "Private" })).disabled).toBe(true);
  cleanup();
  edit({ yours: true, builtIn: "assistant" });
  await screen.findByLabelText("Name");
  expect(screen.queryByRole("group", { name: "Who has access" })).toBeNull();
});

test("who manages the workspace reads whose private agent is there and its cost, and may delete it; a member reads nothing", async () => {
  fake.agents.closed.mockResolvedValue([
    { id: "agent_9", owner: { name: "Ann" } },
    { id: "agent_8", owner: null },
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
  expect(screen.getByText("Budget: $20 per month · Limit per Job: $0.50")).toBeTruthy();
  expect(screen.queryByText("Private agent")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete Ann's private agent" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Ann's private agent?" });
  expect(fake.agents.delete).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.agents.delete.mock.calls[0]?.[0]).toEqual({ id: "agent_9" }));

  cleanup();
  fake.agents.closed.mockClear();
  workspace.role = "member";
  show(<ClosedAgents />);
  expect(fake.agents.closed).not.toHaveBeenCalled();
});
