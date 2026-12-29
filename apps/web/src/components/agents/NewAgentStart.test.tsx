// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("../../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ current: { role: "member", permissions: permissionsAt("member") } }) }));
const { ExistingStart, StartChoice, TemplateStart } = await import("./NewAgentStart.tsx");

const template = (name: string, more: object = {}) =>
  ({
    pluginId: "plugin_1",
    plugin: "law-firm",
    name,
    description: `${name}, for the firm`,
    systemPrompt: "Read the file.",
    skills: ["intake"],
    tools: ["Case law"],
    usedBy: 0,
    pending: false,
    ...more,
  }) as never;

beforeEach(() => {
  fake.harnesses.list.mockResolvedValue([{ id: "h1", name: "Claude", kind: "claude-code", type: "claude-code", model: null }] as never);
  fake.harnesses.models.mockResolvedValue([]);
  fake.agents.templatePreview.mockResolvedValue({
    tables: ["Clients"],
    waiting: [{ key: "plugins.setup.waiting.noTool", values: { tool: "Case law" } }],
    reviewed: "r".repeat(64),
    // Read again by the preview, after an update the list didn't have: what the form shows, with the `reviewed` it sends.
    shown: { systemPrompt: "Read the whole file.", skills: ["intake"], tools: ["Case law"] },
    grants: {
      bundles: [],
      tables: "all",
      missingTables: [],
      tools: [],
      consultMode: "auto",
      consults: [],
      escalateMode: "disabled",
      preferAgents: false,
      selfLearning: [],
      skillPackageIds: [],
      instructions: "Read the whole file.",
    },
  });
  fake.agents.createFromTemplate.mockResolvedValue({ id: "agent_9", waiting: [] });
  fake.agents.duplicate.mockResolvedValue({ id: "agent_8" });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const show = (node: ReactNode) => {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("a template, picked from its plugin's, makes an agent with its own name and additional instructions", async () => {
  fake.agents.templates.mockResolvedValue([template("Intake", { usedBy: 2 }), template("Billing", { pending: true })]);
  const user = show(<TemplateStart harnessId="h1" />);
  expect(await screen.findByText("law-firm")).toBeTruthy();
  expect(screen.getByText("Intake, for the firm · Used by 2 agents")).toBeTruthy();
  // One an update hasn't brought to all its agents yet can't be picked.
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Billing/ }).disabled).toBe(true);
  await user.click(screen.getByRole("radio", { name: /Intake/ }));
  expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Intake");
  expect(await screen.findByText("Also creates the tables Clients.")).toBeTruthy();
  // What it waits for is said before Create.
  expect(screen.getByText(/isn't added as a tool yet/)).toBeTruthy();
  expect(screen.getByText("Read the whole file.")).toBeTruthy();
  expect(screen.queryByText("Read the file.")).toBeNull();
  // What it is given besides, before Create: one that asks every agent says so.
  expect(screen.getByText("May consult: every agent of the workspace it may consult")).toBeTruthy();
  expect(screen.getByText("Tables: all of them")).toBeTruthy();
  await user.clear(screen.getByLabelText("Name"));
  await user.type(screen.getByLabelText("Name"), "Intake, Paris");
  await user.clear(screen.getByLabelText("Description"));
  await user.type(screen.getByLabelText("Description"), "Paris office");
  await user.type(screen.getByLabelText("Additional instructions"), "Answer in French.");
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/agents/$id", params: { id: "agent_9" } }));
  expect(fake.agents.createFromTemplate.mock.calls[0]?.[0]).toEqual({
    pluginId: "plugin_1",
    template: "Intake",
    name: "Intake, Paris",
    description: "Paris office",
    harnessId: "h1",
    model: null,
    access: "workspace",
    extraInstructions: "Answer in French.",
    reviewed: "r".repeat(64),
  });
});

test("with no template installed, it says where they come from", async () => {
  fake.agents.templates.mockResolvedValue([]);
  show(<TemplateStart />);
  expect((await screen.findByRole("link", { name: "open Discover" })).getAttribute("href")).toBe("/settings/plugins");
});

test("a copy of an agent starts as its copy, says what stays behind, and leaves Stem out", async () => {
  fake.agents.list.mockResolvedValue([
    { id: "agent_0", name: "Stem", builtIn: "assistant", template: null, plugin: null, access: "workspace" },
    { id: "agent_1", name: "Clerk", template: null, plugin: null, access: "workspace" },
  ] as never);
  const user = show(<ExistingStart from="agent_1" />);
  expect((await screen.findByLabelText<HTMLInputElement>("Name")).value).toBe("Copy of Clerk");
  for (const item of [
    "Memory",
    "Jobs and conversations",
    "Remembered approvals",
    "Budget",
    "Triggers",
    "Native plugins, unless someone who can install plugins makes the copy",
  ])
    expect(screen.getByText(item)).toBeTruthy();
  expect(screen.queryByText("Stem")).toBeNull();
  await user.clear(screen.getByLabelText("Name"));
  await user.type(screen.getByLabelText("Name"), "Clerk, Lyon");
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(fake.agents.duplicate.mock.calls[0]?.[0]).toEqual({ id: "agent_1", name: "Clerk, Lyon" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/settings/agents/$id", params: { id: "agent_8" } });
});

test("the three ways to start are one choice, each said with what it makes", async () => {
  const picked = vi.fn();
  const user = show(<StartChoice value="scratch" onChange={picked} />);
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /From scratch/ }).checked).toBe(true);
  expect(screen.getByText("A copy of an agent you can read.")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: /From a template/ }));
  expect(picked).toHaveBeenCalledWith("template");
});

test("what can't be read is said: the templates, what a template would make, the agents to copy", async () => {
  fake.agents.templates.mockRejectedValue(new Error("offline"));
  show(<TemplateStart />);
  expect(await screen.findByText("Could not load the templates.")).toBeTruthy();
  cleanup();
  fake.agents.templates.mockResolvedValue([template("Intake")]);
  fake.agents.templatePreview.mockRejectedValue(new Error("offline"));
  const user = show(<TemplateStart harnessId="h1" />);
  await user.click(await screen.findByRole("radio", { name: /Intake/ }));
  expect(await screen.findByText("Could not read what this template would make. Try again.")).toBeTruthy();
  cleanup();
  fake.agents.list.mockRejectedValue(new Error("offline"));
  show(<ExistingStart from="agent_1" />);
  expect(await screen.findByText("Could not load the agent.")).toBeTruthy();
});

test("a copy of an agent of a template keeps following it; one gone since the link was made is said gone", async () => {
  fake.agents.list.mockResolvedValue([
    { id: "agent_1", name: "Intake", template: "Intake", plugin: { id: "plugin_1", name: "law-firm" }, access: "workspace" },
  ] as never);
  show(<ExistingStart from="agent_1" />);
  expect(await screen.findByText("The copy keeps following the template law-firm/Intake.")).toBeTruthy();
  cleanup();
  show(<ExistingStart from="agent_7" />);
  expect(await screen.findByText("That agent no longer exists, or you can't read it.")).toBeTruthy();
});

test("an agent of a template with no additional instructions sends none; a copy with no agent picked yet asks for one", async () => {
  fake.agents.templates.mockResolvedValue([template("Intake")]);
  const user = show(<TemplateStart harnessId="h1" />);
  await user.click(await screen.findByRole("radio", { name: /Intake/ }));
  await screen.findByText("Also creates the tables Clients.");
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(fake.agents.createFromTemplate).toHaveBeenCalled());
  expect(fake.agents.createFromTemplate.mock.calls[0]?.[0]).not.toHaveProperty("extraInstructions");
  cleanup();
  fake.agents.list.mockResolvedValue([{ id: "agent_1", name: "Clerk", template: null, plugin: null, access: "workspace" }] as never);
  show(<ExistingStart />);
  expect(await screen.findByText("Pick an agent")).toBeTruthy();
  expect(screen.queryByLabelText("Name")).toBeNull();
});
