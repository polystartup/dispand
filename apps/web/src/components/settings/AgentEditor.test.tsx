// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { cliHarness, runnerRow } = await import("../../test/fixtures.ts");
type Rules = import("../../test/fake-api.ts").Outputs["agents"]["cliRules"];
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children, useNavigate: () => vi.fn() }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner" } }),
}));
const { AgentEditor } = await import("./AgentEditor.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
type Agent = NonNullable<Parameters<typeof AgentEditor>[0]["agent"]>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

// The Spending section reads the agent's limits apart from the form: none set.
beforeEach(() => {
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
  fake.runners.list.mockResolvedValue([runnerRow({ kind: "bare" })]);
});

const platform = {
  packageId: "pkg_platform",
  name: "dispand-platform",
  description: "How Dispand works.",
  builtIn: true,
  plugin: null,
  skills: [],
  requiredTools: [],
};
const writing = { packageId: "pkg_writing", name: "writing", description: "House style.", builtIn: false, plugin: null, skills: [], requiredTools: [] };
const agent = {
  id: "agent_1",
  name: "Assistant",
  description: "",
  harnessId: "harness_1",
  systemPrompt: "",
  bundles: ["data", "configure"],
  dataTables: "all",
  builtIn: "assistant",
  skills: [{ packageId: "pkg_platform", name: "dispand-platform" }],
  tools: [],
  consults: [],
  selfLearning: [],
  plugin: null,
} as unknown as Agent;

function mount(shown: Agent, rules: Rules = [], granted: string[] = []) {
  fake.harnesses.list.mockResolvedValue([cliHarness({ id: "harness_1" })]);
  fake.harnesses.models.mockResolvedValue([{ id: "sonnet", label: "Sonnet" }]);
  fake.skills.list.mockResolvedValue([platform, writing]);
  fake.tools.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.agents.people.mockResolvedValue([{ id: "user_ann", name: "Ann", profile: true }]);
  fake.agents.toolAsk.mockResolvedValue([]);
  fake.agents.cliRules.mockResolvedValue(rules);
  fake.agents.nativePlugins.mockResolvedValue(granted);
  fake.plugins.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentEditor agent={shown} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const refused = (code: string, message: string) => Object.assign(new Error(message), { code });

test("remembered CLI rules are removed independently from the agent form and refreshed", async () => {
  const rules: Rules = [
    { cli: "claude-code", rule: "Bash(npm test:*)", decision: "allow" },
    { cli: "codex", rule: "FileChange", decision: "deny" },
  ];
  const user = mount(agent, rules);
  fake.agents.removeCliRule.mockImplementation(async () => {
    fake.agents.cliRules.mockResolvedValue([rules[1]!]);
    return { ok: true };
  });
  await user.click(await screen.findByRole("button", { name: "Remove Claude Code Allow Bash(npm test:*)" }));
  expect(fake.agents.removeCliRule).toHaveBeenCalledWith({ id: agent.id, cli: "claude-code", rule: "Bash(npm test:*)" }, expect.anything());
  expect(fake.agents.update).not.toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "Remove Codex Deny FileChange" })).toBeTruthy();
  expect(screen.queryByText("Bash(npm test:*)")).toBeNull();
  expect(screen.getByText("Removing a rule takes effect when this agent starts its next session.")).toBeTruthy();
});

test("a failed CLI removal keeps the rule visible and gives a retry message", async () => {
  fake.agents.removeCliRule.mockRejectedValue(new Error("private failure"));
  const user = mount(agent, [{ cli: "claude-code", rule: "Bash", decision: "deny" }]);
  await user.click(await screen.findByRole("button", { name: "Remove Claude Code Deny Bash" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not remove the CLI permission. Try again.");
  expect(screen.getByRole("button", { name: "Remove Claude Code Deny Bash" })).toBeTruthy();
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("the Assistant's page locks its platform skill, with the reason", async () => {
  mount(agent);
  const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: /dispand-platform/ });
  expect(box.checked).toBe(true);
  expect(box.disabled).toBe(true);
  expect(screen.getByText("Stem keeps its platform skill.")).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /writing/ }).disabled).toBe(false);
});

test("Stem's page fits its role: no name, description, rights, escalation or prefer switch; its own instructions label; its stored name saved unchanged", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, consultMode: "auto", escalateMode: "auto", preferAgents: true, escalations: [] } as unknown as Agent);
  expect(await screen.findByLabelText("Your instructions for Stem")).toBeTruthy();
  expect(screen.getByText("Added to Stem's own instructions in every conversation, such as how you like answers written.")).toBeTruthy();
  expect(screen.getByText(/Stem works on every table and can create and change tables\. Everything else it changes/)).toBeTruthy();
  for (const label of ["Name", "Description", "System prompt"]) expect(screen.queryByLabelText(label)).toBeNull();
  expect(screen.queryByRole("group", { name: "What its Jobs may do" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "May escalate" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "Prefer to ask agents over humans" })).toBeNull();
  // A bare runner: native plugins have no effect there.
  expect(screen.queryByRole("region", { name: "Native plugins" })).toBeNull();
  const consult = within(screen.getByRole("radiogroup", { name: "May consult" }));
  expect(consult.getAllByRole("radio").map((r) => r.closest("label")!.querySelector("span")!.textContent)).toEqual(["Every agent", "Only these", "None"]);
  expect(consult.getByRole<HTMLInputElement>("radio", { name: /^Every agent/ }).checked).toBe(true);
  expect(screen.getByText("Edit in Spending")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ id: agent.id, name: "Assistant", bundles: ["data", "configure"] });
});

test("an ordinary agent's page keeps its name, description, rights, escalation and native plugins, and the usual mode names", async () => {
  mount({ ...agent, builtIn: undefined, consultMode: "auto", escalateMode: "auto", escalations: [] } as unknown as Agent);
  expect(await screen.findByLabelText("Name")).toBeTruthy();
  expect(screen.getByLabelText("Description")).toBeTruthy();
  expect(screen.getByLabelText("System prompt")).toBeTruthy();
  expect(screen.getByRole("group", { name: "What its Jobs may do" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "May escalate" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Prefer to ask agents over humans" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Native plugins" })).toBeTruthy();
  expect(within(screen.getByRole("radiogroup", { name: "May consult" })).getByRole("radio", { name: /^Auto/ })).toBeTruthy();
  expect(screen.queryByText("Edit in Spending")).toBeNull();
});

test("Stem shows its native plugins when its harness is a CLI on a container runner", async () => {
  fake.runners.list.mockResolvedValue([runnerRow({ kind: "container" })]);
  mount(agent);
  expect(await screen.findByRole("region", { name: "Native plugins" })).toBeTruthy();
});

test("Stem shows a native plugin it was granted wherever it runs, so it can be taken away", async () => {
  mount(agent, [], ["plugin_a"]);
  expect(await screen.findByRole("region", { name: "Native plugins" })).toBeTruthy();
});

test("another agent's page leaves the platform skill's box free", async () => {
  mount({ ...agent, builtIn: undefined });
  const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: /dispand-platform/ });
  expect(box.disabled).toBe(false);
  expect(screen.queryByText("Stem keeps its platform skill.")).toBeNull();
});

test("a save past a CLI session's limits says, in a whole sentence, what its sessions will leave out", async () => {
  const shown = { ...agent, builtIn: undefined } as unknown as Agent;
  fake.agents.update.mockResolvedValue({ ...shown, leftOut: { skills: { max: 50, names: [] }, runnerTools: { max: 20, names: ["Mail", "Search"] } } });
  const user = mount(shown);
  const sentence = "A CLI session gets at most 20 runner tools, so these 2 tools will be left out: Mail and Search.";
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect((await screen.findByText(sentence)).getAttribute("role")).toBe("status");
});

test("the agent page tells the one skill its sessions will leave out", async () => {
  mount({ ...agent, builtIn: undefined, leftOut: { skills: { max: 50, names: ["writing"] }, runnerTools: { max: 20, names: [] } } });
  expect((await screen.findByText("A CLI session gets at most 50 skills, so the skill writing will be left out.")).getAttribute("role")).toBe("status");
});

test.each(["FORBIDDEN", "BAD_REQUEST"])("a %s refusal shows the server's reason", async (code) => {
  fake.agents.update.mockRejectedValue(refused(code, "The Assistant keeps its platform skill"));
  const user = mount(agent);
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The Assistant keeps its platform skill");
});

test("a keyed validation error shows its translated sentence on the form", async () => {
  fake.agents.update.mockRejectedValue(
    Object.assign(refused("BAD_REQUEST", "« Nom » doit contenir au moins 1 caractère."), {
      data: { key: "validation.too_small.string", values: { field: "Nom", count: 1 } },
    }),
  );
  const user = mount(agent);
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("« Nom » doit contenir au moins 1 caractère.");
});

test("a name Dispand can't store blocks the save, says why on its field, and clears as it is put right", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, builtIn: undefined });
  const name = await screen.findByLabelText<HTMLInputElement>("Name");
  await user.clear(name);
  await user.paste("Note\u0000taker");
  await user.click(screen.getByRole("button", { name: "Save" }));
  const message = await screen.findByRole("alert");
  expect(message.textContent).toBe("“Name” contains a character Dispand can't store (NUL or a lone surrogate).");
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(name.getAttribute("aria-describedby")?.split(" ")).toContain(message.id);
  expect(fake.agents.update).not.toHaveBeenCalled();
  await user.clear(name);
  await user.type(name, "Note taker");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(name.getAttribute("aria-invalid")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ id: agent.id, name: "Note taker" });
});

test("a save the checks stop takes the last save's banner away: the edit isn't saved", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, builtIn: undefined });
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect(await screen.findByText("Agent saved.")).toBeTruthy();
  await user.click(screen.getByLabelText("System prompt"));
  await user.paste("\u0000");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("“System prompt” contains a character Dispand can't store (NUL or a lone surrogate).");
  expect(screen.queryByText("Agent saved.")).toBeNull();
  expect(fake.agents.update).toHaveBeenCalledTimes(1);
});

test.each([
  ["a failure the server didn't explain", refused("INTERNAL_SERVER_ERROR", "Internal server error")],
  ["a network failure", new TypeError("Failed to fetch")],
])("%s keeps the generic text", async (_, error) => {
  fake.agents.update.mockRejectedValue(error);
  const user = mount(agent);
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save the agent. Check the details and try again.");
});

test("the self-learning switches set and clear the agent's targets, and writing the workspace's memory says what it does", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, selfLearning: ["agent"] } as unknown as Agent);
  const learns = within(await screen.findByRole("group", { name: "Learns" }));
  expect(learns.getByRole<HTMLInputElement>("checkbox", { name: /Its own memory/ }).checked).toBe(true);
  // The Assistant's switch is its own, never locked.
  const workspace = learns.getByRole<HTMLInputElement>("checkbox", { name: /The workspace's memory/ });
  expect(workspace.disabled).toBe(false);
  expect(learns.getByText("What it writes steers every agent of the workspace.")).toBeTruthy();
  await user.click(workspace);
  await user.click(learns.getByRole("checkbox", { name: /Its own memory/ }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ id: "agent_1", selfLearning: ["workspace"] });
  await user.click(workspace);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[1]![0]).toMatchObject({ selfLearning: [] });
});

test("the shared picker saves the selected model and can restore the harness default", async () => {
  const user = mount(agent);
  fake.agents.update.mockResolvedValue(agent);
  await user.click(await screen.findByRole("button", { name: "Sonnet" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update).toHaveBeenCalledWith(expect.objectContaining({ harnessId: "harness_1", model: "sonnet" }), expect.anything());
  await user.click(screen.getByRole("button", { name: "CLI default" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls.at(-1)![0]).not.toHaveProperty("model");
});

test("the agent form is in French, the built-in agent shown as Stem", async () => {
  fake.harnesses.list.mockResolvedValue([cliHarness({ id: "harness_1" })]);
  fake.skills.list.mockResolvedValue([platform]);
  fake.tools.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.agents.people.mockResolvedValue([{ id: "user_ann", name: "Ann", profile: true }]);
  fake.agents.toolAsk.mockResolvedValue([]);
  fake.agents.cliRules.mockResolvedValue([]);
  fake.agents.nativePlugins.mockResolvedValue([]);
  fake.plugins.list.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AgentEditor agent={agent} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Stem garde sa compétence de plateforme.")).toBeTruthy();
  expect(screen.getByLabelText("Vos instructions pour Stem")).toBeTruthy();
  expect(within(screen.getByRole("radiogroup", { name: "Peut consulter" })).getByRole("radio", { name: /^Tous les agents/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Enregistrer" })).toBeTruthy();
});

test("the prefer switch shows only when neither mode is disabled, keeps its value hidden, and saves the escalation mode", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const shown = { ...agent, builtIn: undefined, consultMode: "auto", escalateMode: "disabled", preferAgents: true, escalations: [] } as unknown as Agent;
  const user = mount(shown);
  await screen.findByRole("heading", { name: "May escalate" });
  expect(screen.queryByRole("switch", { name: "Prefer to ask agents over humans" })).toBeNull();
  const escalate = within(screen.getByRole("radiogroup", { name: "May escalate" }));
  await user.click(escalate.getByRole("radio", { name: /^Whitelist/ }));
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Prefer to ask agents over humans" }).checked).toBe(true);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ escalateMode: "whitelist", escalations: [], preferAgents: true });
});
