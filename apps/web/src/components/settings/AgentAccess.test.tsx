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
  fake.access.get.mockResolvedValue({ version: "v1" } as never);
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

const QUIET = {
  losing: { names: [], others: 0 },
  using: { names: [], restricted: 0 },
  stopChanging: 0,
  selfLosesManage: false,
  privateTo: null,
  refused: null,
  notes: {},
};
/** The server's check of opening or narrowing it: `said` of the agent, its version named after it. */
const checking = (said: object) =>
  fake.access.preview.mockImplementation((async (change: { kind: string; id: string }) => ({
    items: [{ ...QUIET, kind: change.kind, id: change.id, version: `${change.id}-checked`, ...said }],
  })) as never);
const state = (given: object = {}) => ({
  version: "v1",
  name: "Clerk",
  owner: { userId: "u_pat", name: "Pat" },
  access: "private",
  settings: ["private", "workspace"],
  gives: "edit",
  grants: [],
  manage: true,
  you: "u_pat",
  workspace: "Acme",
  ...given,
});
/** Its line's Change, then the dialog it opens. */
const change = async (user: ReturnType<typeof userEvent.setup>, title = "Who has access to Clerk") => {
  await user.click(await screen.findByRole("button", { name: /^(Change|Modifier)$/ }));
  return screen.findByRole("dialog", { name: title });
};

test("opening a private agent in its dialog says what the workspace will read, and saves who has access apart from its form", async () => {
  fake.access.get.mockResolvedValue(state() as never);
  checking({ notes: { opening: { memory: true, triggers: true } } });
  const user = edit({ access: "private" });
  const dialog = await change(user);
  await user.click(within(dialog).getByRole("radio", { name: /^Workspace/ }));
  expect(
    within(dialog).getByText(
      "Everyone in the workspace will see its instructions, skills and tools, can change them, and can use it. Its triggers and past Jobs stay private, but managers will see in Audit what it did while it was private, and a chat of yours that consulted it shows those consults to whoever you share it with.",
    ),
  ).toBeTruthy();
  expect(await within(dialog).findByText(/The workspace will also read what it has learned\./)).toBeTruthy();
  expect(within(dialog).getByRole("link", { name: "Look through and clear it first" }).getAttribute("href")).toContain("?tab=memory");
  expect(within(dialog).getByText("Colleagues' changes to it will apply to your private triggers too, with your accounts.")).toBeTruthy();
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save access" }).getAttribute("aria-disabled")).toBe("false"));
  await user.click(within(dialog).getByRole("button", { name: "Save access" }));
  await waitFor(() =>
    expect(fake.access.set.mock.calls[0]?.[0]).toEqual({
      kind: "agent",
      id: "agent_1",
      access: "workspace",
      grants: [],
      version: "agent_1-checked",
      takeOver: false,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("opening a private agent to a list says what the list will read, its memory too, before it goes", async () => {
  fake.access.get.mockResolvedValue(state({ settings: ["private", "workspace", "custom"] }) as never);
  checking({ notes: { opening: { memory: true, triggers: false } } });
  const user = edit({ access: "private" });
  const dialog = await change(user);
  await user.click(within(dialog).getByRole("radio", { name: /^Custom/ }));
  expect(await within(dialog).findByText(/^The people on its list will see its instructions, skills and tools and can use it/)).toBeTruthy();
  expect(await within(dialog).findByText(/The people on its list will also read what it has learned\./)).toBeTruthy();
  expect(within(dialog).getByRole("link", { name: "Look through and clear it first" }).getAttribute("href")).toContain("?tab=memory");
});

test("at View alone, its settings are read, not changed, and it says whom to ask", async () => {
  edit({ builtIn: undefined, access: "custom", edits: false });
  expect(await screen.findByText("You can use this agent and read its settings. To change them, ask its owner for Can edit.")).toBeTruthy();
  expect(screen.getByLabelText("Name").matches(":disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(true);
});

test("Save stays off until opening it is checked; unchecked, it says so with Try again", async () => {
  fake.access.get.mockResolvedValue(state() as never);
  fake.access.preview.mockRejectedValueOnce(new Error("down"));
  checking({ notes: { opening: { memory: false, triggers: false } } });
  const user = edit({ access: "private" });
  const dialog = await change(user);
  await user.click(within(dialog).getByRole("radio", { name: /^Workspace/ }));
  const alert = await within(dialog).findByRole("alert");
  expect(alert.textContent).toContain("Couldn’t check what this change does.");
  const save = within(dialog).getByRole("button", { name: "Save access" });
  expect(save.getAttribute("aria-disabled")).toBe("true");
  await user.click(save);
  expect(fake.access.set).not.toHaveBeenCalled();
  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(save.getAttribute("aria-disabled")).toBe("false"));
});

test("an agent opened with the private agent it consults, in one save, keeps consulting it", async () => {
  fake.access.get.mockResolvedValue(state() as never);
  checking({ notes: { opening: { memory: false, triggers: false } } });
  const user = edit({ access: "private", consultMode: "whitelist", consults: [{ agentId: "agent_2" }] });
  expect(await screen.findByRole("button", { name: "Remove Ledger" })).toBeTruthy();
  const dialog = await change(user);
  await user.click(within(dialog).getByRole("radio", { name: /^Workspace/ }));
  // Ledger was opened with it: read again, the list says so.
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1" }), agentRow({ id: "agent_2", name: "Ledger", access: "workspace" })]);
  const save = within(dialog).getByRole("button", { name: "Save access" });
  await waitFor(() => expect(save.getAttribute("aria-disabled")).toBe("false"));
  await user.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(fake.agents.list.mock.calls.length).toBeGreaterThan(1));
  expect(screen.getByRole("button", { name: "Remove Ledger" })).toBeTruthy();
});

test("with nothing learned and no private trigger, opening says neither, in French too", async () => {
  fake.access.get.mockResolvedValue(state() as never);
  checking({ notes: { opening: { memory: false, triggers: false } } });
  const user = edit({ access: "private" }, "fr");
  const dialog = await change(user, "Qui a accès à Clerk");
  await user.click(within(dialog).getByRole("radio", { name: /^Espace de travail/ }));
  expect(await within(dialog).findByText(/^Tout l’espace de travail verra ses instructions/)).toBeTruthy();
  await waitFor(() =>
    expect(
      within(dialog)
        .getByRole("button", { name: /^Enregistrer/ })
        .getAttribute("aria-disabled"),
    ).toBe("false"),
  );
  expect(within(dialog).queryByRole("link")).toBeNull();
  expect(within(dialog).queryByText(/vos déclencheurs privés/)).toBeNull();
});

test.each([
  {
    language: "en" as const,
    title: "Who has access to Clerk",
    narrow: "What uses it keeps it: for anyone else, its triggers, workflows and the agents that consult it stop at their next use, saying why.",
    privateTo: "Clerk will be private to Pat, who owns it, not to you.",
  },
  {
    language: "fr" as const,
    title: "Qui a accès à Clerk",
    narrow:
      "Ce qui l’utilise le garde : pour toute autre personne, ses déclencheurs, ses workflows et les agents qui le consultent s’arrêtent à leur prochaine utilisation, en disant pourquoi.",
    privateTo: "Seule la personne propriétaire, Pat, aura accès à Clerk, pas vous.",
  },
])("a manager making a colleague's agent private is told it stays theirs and what stops: $language", async ({ language, title, narrow, privateTo }) => {
  fake.access.get.mockResolvedValue(state({ access: "workspace", you: "u_mia" }) as never);
  checking({ privateTo: "Pat" });
  const user = edit({}, language);
  const dialog = await change(user, title);
  await user.click(within(dialog).getByRole("radio", { name: language === "en" ? /^Private/ : /^Privé/ }));
  expect(within(dialog).getByText(narrow)).toBeTruthy();
  expect(await within(dialog).findByText(privateTo)).toBeTruthy();
});

test("a plugin's agent offers no Private, and says its ways out; the server's reason for a refused save is said as it wrote it", async () => {
  fake.access.get.mockResolvedValue(state({ access: "workspace", settings: ["workspace"] }) as never);
  const user = edit({ template: "clerk", plugin: { name: "Books" } });
  const dialog = await change(user);
  expect(within(dialog).queryByRole("radio", { name: /^Private/ })).toBeNull();
  expect(
    within(dialog).getByText(
      "An agent from a plugin stays open to the workspace, never private or to a list: its plugin updates it for everyone. Make a private copy of it, or unlink it from its plugin first.",
    ),
  ).toBeTruthy();
  cleanup();

  fake.access.get.mockResolvedValue(state() as never);
  checking({ notes: { opening: { memory: false, triggers: false } } });
  fake.access.set.mockRejectedValue(Object.assign(new Error("A trigger of it waits on a private agent."), { code: "BAD_REQUEST" }));
  const again = edit({ access: "private" });
  const opened = await change(again);
  await again.click(within(opened).getByRole("radio", { name: /^Workspace/ }));
  await waitFor(() => expect(within(opened).getByRole("button", { name: "Save access" }).getAttribute("aria-disabled")).toBe("false"));
  await again.click(within(opened).getByRole("button", { name: "Save access" }));
  expect((await within(opened).findByRole("alert")).textContent).toBe("A trigger of it waits on a private agent.");
});

test("Stem says why it is everyone's, with no dialog to change it", async () => {
  edit({ builtIn: "assistant" });
  await screen.findByLabelText("Name");
  expect(screen.getByText("Everyone in the workspace. Stem works for everyone, so it is never private or open to a list.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  expect(fake.access.get).not.toHaveBeenCalled();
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

test("a skill of the agent its reader can't open is a restricted item, never named, which they may remove before saving", async () => {
  fake.agents.update.mockResolvedValue(agentRow({ id: "agent_1" }) as never);
  const user = edit({
    skills: [
      { packageId: "sk_closed", name: "A restricted item", requiredToolIds: [], restricted: true },
      { packageId: "sk_other", name: "A restricted item", requiredToolIds: [], restricted: true },
    ],
  });
  expect(await screen.findAllByText("A restricted item")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "Remove restricted item 1" }));
  expect(screen.getAllByText("A restricted item")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fake.agents.update.mock.calls[0]?.[0]).toMatchObject({ skillPackageIds: ["sk_other"] }));
});
