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
const workspace = { role: "manager" };
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { children?: React.ReactNode; to: string; params?: { id: string }; hash?: string; onClick?: () => void }) => (
    <a
      href={`${props.to.replace("$id", props.params?.id ?? "")}${props.hash ? `#${props.hash}` : ""}`}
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
const { SkillAccess } = await import("./SkillAccess.tsx");
const { ClosedSkills } = await import("./ClosedSkills.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const QUIET = {
  losing: { names: [], others: 0 },
  using: { names: [], restricted: 0 },
  stopChanging: 0,
  selfLosesManage: false,
  privateTo: null,
  refused: null,
  notes: {},
};
const state = (given: object = {}) => ({
  version: "v1",
  name: "notes",
  owner: { userId: "u_pat", name: "Pat" },
  access: "workspace",
  settings: ["private", "workspace"],
  gives: "edit",
  grants: [],
  manage: true,
  you: "u_pat",
  workspace: "Acme",
  ...given,
});

beforeEach(() => {
  fake.access.set.mockResolvedValue({ version: "v2" });
  fake.access.preview.mockImplementation((async (change: { kind: string; id: string }) => ({
    items: [{ ...QUIET, kind: change.kind, id: change.id, version: `${change.id}-checked`, using: { names: ["Clerk"], restricted: 1 } }],
  })) as never);
});

const show = (ui: React.ReactNode, language: "en" | "fr" = "en") => {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};
const skill = (given: object = {}) => ({ packageId: "sk_1", builtIn: false, plugin: null, ...given });
const change = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: /^(Change|Modifier)$/ }));
  return screen.findByRole("dialog", { name: /notes/ });
};

test("a skill is Workspace or Private, never Custom; narrowing it names the agents that will stop for others, and saves", async () => {
  fake.access.get.mockResolvedValue(state() as never);
  const user = show(<SkillAccess pkg={skill()} />);
  const dialog = await change(user);
  expect(within(dialog).queryByRole("radio", { name: /^Custom/ })).toBeNull();
  // A skill costs nothing: who oversees reads that it is there and whose.
  expect(
    within(dialog).getByText(
      "Only you. People who oversee the workspace see that it exists and its owner, and may delete it, but not its name or what’s in it.",
    ),
  ).toBeTruthy();
  await user.click(within(dialog).getByRole("radio", { name: /^Private/ }));
  expect(within(dialog).getByText("Agents that use it keep it for you. For anyone else, they stop at their next use, saying why.")).toBeTruthy();
  expect(
    await within(dialog).findByText("Clerk and a restricted item use notes and are open to people who will lose access. They will stop for those people."),
  ).toBeTruthy();
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save access" }).getAttribute("aria-disabled")).toBe("false"));
  await user.click(within(dialog).getByRole("button", { name: "Save access" }));
  await waitFor(() =>
    expect(fake.access.set.mock.calls[0]?.[0]).toEqual({ kind: "skill", id: "sk_1", access: "private", grants: [], version: "sk_1-checked", takeOver: false }),
  );
});

test("a plugin's skill and the built-in one stay the workspace's, and one Stem carries says to take it off Stem first, with the way there", async () => {
  fake.access.get.mockResolvedValue(state({ settings: ["workspace"] }) as never);
  let user = show(<SkillAccess pkg={skill({ plugin: { name: "Books" } })} />);
  let dialog = await change(user);
  expect(within(dialog).queryByRole("radio", { name: /^Private/ })).toBeNull();
  expect(within(dialog).getByText("A skill from a plugin stays the workspace's.")).toBeTruthy();
  cleanup();

  user = show(<SkillAccess pkg={skill({ builtIn: true })} />);
  dialog = await change(user);
  expect(within(dialog).getByText("The built-in skill stays the workspace's.")).toBeTruthy();
  cleanup();

  fake.agents.assistant.mockResolvedValue({ agentId: "agent_stem", triggerId: "trigger_chat" } as never);
  user = show(<SkillAccess pkg={skill()} />);
  dialog = await change(user);
  const link = await within(dialog).findByRole("link", { name: "Stem's skills" });
  expect(link.getAttribute("href")).toBe("/settings/agents/agent_stem#agent-skills");
  expect(dialog.textContent).toContain("Stem carries this skill, so it stays the workspace's. To make it private, take it off Stem's skills first.");
  await user.click(link);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  cleanup();

  user = show(<SkillAccess pkg={skill()} />, "fr");
  dialog = await change(user);
  expect(await within(dialog).findByRole("link", { name: "compétences de Stem" })).toBeTruthy();
});

test("whoever oversees private items reads whose Private skill is there and when it was made, never its name, and may delete it; a member reads nothing", async () => {
  fake.skills.closed.mockResolvedValue([
    { id: "sk_9", owner: { name: "Ann" }, createdAt: new Date("2026-03-04T10:00:00Z") },
    { id: "sk_8", owner: null, createdAt: new Date("2026-05-06T10:00:00Z") },
  ]);
  fake.skills.delete.mockRejectedValueOnce(new Error("Try again.")).mockResolvedValue(undefined as never);
  const user = show(<ClosedSkills />);
  expect(await screen.findByText("Private, Ann's")).toBeTruthy();
  expect(screen.getByText("Private, someone's")).toBeTruthy();
  expect(screen.getByText("Made Mar 4, 2026")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete Ann's private skill made Mar 4, 2026" }));
  let dialog = await screen.findByRole("dialog", { name: "Delete Ann's private skill made Mar 4, 2026?" });
  expect(fake.skills.delete).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Try again.");
  // Closed with Escape, as with Cancel, the next confirmation starts without the failed delete's error.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(screen.getByRole("button", { name: "Delete someone's private skill made May 6, 2026" }));
  dialog = await screen.findByRole("dialog", { name: "Delete someone's private skill made May 6, 2026?" });
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(fake.skills.delete.mock.calls[1]?.[0]).toEqual({ packageId: "sk_8" }));

  cleanup();
  fake.skills.closed.mockClear();
  workspace.role = "member";
  show(<ClosedSkills />);
  expect(fake.skills.closed).not.toHaveBeenCalled();
});

test("cancelled, the confirmation forgets a failed delete", async () => {
  fake.skills.closed.mockResolvedValue([{ id: "sk_9", owner: { name: "Ann" }, createdAt: new Date("2026-03-04T10:00:00Z") }]);
  fake.skills.delete.mockRejectedValue(new Error("Try again."));
  const user = show(<ClosedSkills />);
  await user.click(await screen.findByRole("button", { name: "Delete Ann's private skill made Mar 4, 2026" }));
  let dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await within(dialog).findByRole("alert");
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Delete Ann's private skill made Mar 4, 2026" }));
  dialog = await screen.findByRole("dialog");
  expect(within(dialog).queryByRole("alert")).toBeNull();
});
