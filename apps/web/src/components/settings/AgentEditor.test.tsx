// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { cliHarness } = await import("../../test/fixtures.ts");
type Rules = import("../../test/fake-api.ts").Outputs["agents"]["cliRules"];
type Asks = import("../../test/fake-api.ts").Outputs["agents"]["toolAsk"];
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, target }: { children: React.ReactNode; to: string; target?: string }) => (
    <a href={to} target={target}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner", permissions: permissionsAt("owner") } }),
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
});

const platform = {
  packageId: "pkg_platform",
  name: "dispand-platform",
  description: "How Dispand works.",
  builtIn: true,
  access: "workspace" as const,
  plugin: null,
  skills: [],
  requiredTools: [],
};
const writing = {
  packageId: "pkg_writing",
  name: "writing",
  description: "House style.",
  builtIn: false,
  access: "workspace" as const,
  plugin: null,
  skills: [],
  requiredTools: [],
};
const agent = {
  id: "agent_1",
  name: "Stem",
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

function mount(shown: Agent | undefined, rules: Rules = [], harness = cliHarness({ id: "harness_1" }), skills = [platform, writing], asks: Asks = []) {
  fake.harnesses.list.mockResolvedValue([harness]);
  fake.harnesses.models.mockResolvedValue([{ id: "sonnet", label: "Sonnet" }]);
  fake.skills.list.mockResolvedValue(skills);
  fake.tools.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.agents.people.mockResolvedValue([{ id: "user_ann", name: "Ann", profile: true }]);
  fake.agents.toolAsk.mockResolvedValue(asks);
  fake.agents.cliRules.mockResolvedValue(rules);
  fake.agents.nativePlugins.mockResolvedValue([]);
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

test("a refused change to Ask before use says so, by its tool, and leaves the switch as it is saved", async () => {
  const last30Days = { asked: 0, allowed: 0, declined: 0, people: 0, ran: 0 };
  const asks: Asks = [
    { toolId: "tool_mail", name: "Mail", actions: [{ name: "send", description: "", readOnly: false, permission: "run", last30Days, limits: null }] },
  ];
  const mail = { ...agent, tools: [{ toolId: "tool_mail", name: "Mail", explicit: true }] } as unknown as Agent;
  const user = mount(mail, undefined, undefined, undefined, asks);
  fake.agents.setToolPermission.mockRejectedValue(new Error("private failure"));
  const ask = () => screen.findByRole<HTMLInputElement>("switch", { name: "Ask before Mail send", hidden: true });
  await user.click(await ask());
  expect(fake.agents.setToolPermission.mock.calls[0]![0]).toEqual({ agentId: agent.id, toolId: "tool_mail", action: "send", permission: "ask" });
  expect((await screen.findByRole("alert")).textContent).toBe("Could not change “send”: it still works as shown. Try again.");
  expect((await ask()).checked).toBe(false);
});

test("Stem's page is an agent's, escalation and the prefer switch included, without renaming; what it changes is saved", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, consultMode: "auto", escalateMode: "auto", preferAgents: true, escalations: [] } as unknown as Agent);
  expect((await screen.findByLabelText<HTMLInputElement>("Name")).disabled).toBe(true);
  expect(screen.getByText("Stem is the workspace's built-in agent: it can't be renamed or deleted.")).toBeTruthy();
  expect(screen.getByLabelText("Description")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Native plugins" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "May escalate" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Prefer to ask agents over humans" })).toBeTruthy();
  const consult = within(screen.getByRole("radiogroup", { name: "May consult" }));
  expect(consult.getAllByRole("radio").map((r) => r.closest("label")!.querySelector("span")!.textContent)).toEqual(["Disabled", "Auto", "Whitelist"]);
  expect(consult.getByRole<HTMLInputElement>("radio", { name: /^Auto/ }).checked).toBe(true);
  expect(screen.getByText("Edit in Spending")).toBeTruthy();

  await user.click(await screen.findByRole("checkbox", { name: /dispand-platform/ }));
  await user.click(within(screen.getByRole("group", { name: "What its Jobs may do" })).getByRole("checkbox", { name: /Change tables and fields/ }));
  await user.type(screen.getByLabelText("System prompt"), "We are a law firm.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({
    id: agent.id,
    name: "Stem",
    systemPrompt: "We are a law firm.",
    bundles: ["data"],
    skillPackageIds: [],
  });
});

test("Stem's page for one who can't change workspace settings reads its settings and says who changes them", async () => {
  mount({ ...agent, consultMode: "auto", escalateMode: "auto", preferAgents: true, escalations: [], edits: false } as unknown as Agent);
  expect(
    await screen.findByText("You can use Stem and read its settings. Changing them takes Change workspace settings: ask someone who holds it."),
  ).toBeTruthy();
  expect(screen.getByLabelText("System prompt").matches(":disabled")).toBe(true);
});

test("an ordinary agent's page keeps its name, description, rights, escalation and native plugins", async () => {
  mount({ ...agent, builtIn: undefined, consultMode: "auto", escalateMode: "auto", escalations: [] } as unknown as Agent);
  expect(await screen.findByLabelText("Name")).toBeTruthy();
  expect(screen.getByLabelText("Description")).toBeTruthy();
  expect(screen.getByLabelText("System prompt")).toBeTruthy();
  expect(screen.getByRole("group", { name: "What its Jobs may do" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "May escalate" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Prefer to ask agents over humans" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Native plugins" })).toBeTruthy();
  expect(screen.queryByText("Edit in Spending")).toBeNull();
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
  fake.agents.update.mockRejectedValue(refused(code, "Stem can't be renamed."));
  const user = mount(agent);
  await user.click(await screen.findByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Stem can't be renamed.");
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

test("Save spins while the save runs, then says Saved beside the button, where the person clicked", async () => {
  let done: (a: Agent) => void = () => {};
  fake.agents.update.mockReturnValue(new Promise<Agent>((resolve) => (done = resolve)) as never);
  const user = mount({ ...agent, builtIn: undefined });
  const save = await screen.findByRole("button", { name: "Save" });
  await user.click(save);
  expect(save.hasAttribute("disabled")).toBe(true);
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(save.parentElement!.textContent).toContain("Saving…");
  done(agent);
  expect(await within(save.parentElement!).findByText("Saved")).toBeTruthy();
  expect(save.hasAttribute("disabled")).toBe(false);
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
  expect(screen.queryByText("Saved")).toBeNull();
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
  // Stem's switch is its own, never locked.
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
  const picker = await screen.findByRole("button", { name: /^Model / });
  await user.click(picker);
  await user.click(await screen.findByRole("button", { name: "Sonnet" }));
  await user.keyboard("{Escape}");
  // Its label, not its id.
  expect(picker.textContent).toContain("Sonnet");
  expect(picker.textContent).not.toContain("sonnet");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update).toHaveBeenCalledWith(expect.objectContaining({ harnessId: "harness_1", model: "sonnet" }), expect.anything());
  await user.click(picker);
  await user.click(screen.getByRole("button", { name: "CLI default" }));
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Save" }));
  // Said, not left out: an update that leaves the model out keeps it.
  expect(fake.agents.update.mock.calls.at(-1)![0]).toMatchObject({ model: null });
});

test("the model button says the harness's default model by its label, and a model the list lacks by its id", async () => {
  mount(agent, [], cliHarness({ id: "harness_1", model: "sonnet" }));
  const picker = await screen.findByRole("button", { name: /^Model / });
  await vi.waitFor(() => expect(picker.textContent).toContain("Sonnet"));
  cleanup();
  mount({ ...agent, model: "unlisted-model" });
  const unlisted = await screen.findByRole("button", { name: /^Model / });
  await vi.waitFor(() => expect(unlisted.textContent).toContain("unlisted-model"));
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
  expect(await screen.findByText("Stem est l’agent intégré de l’espace de travail : il ne peut être ni renommé ni supprimé.")).toBeTruthy();
  expect(within(screen.getByRole("radiogroup", { name: "Peut consulter" })).getByRole("radio", { name: /^Auto/ })).toBeTruthy();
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
  // Only what changed, with its value as read: the hidden preference stays as it is.
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ escalateMode: "whitelist", read: { escalateMode: "disabled" } });
  expect(fake.agents.update.mock.calls[0]![0]).not.toHaveProperty("preferAgents");
});

test("the links to add a skill or an MCP server open a new tab, so a draft being written stays", async () => {
  mount(undefined, [], undefined, []);
  const skill = await screen.findByRole("link", { name: /Add one/ });
  const tool = await screen.findByRole("link", { name: /Add an MCP server/ });
  expect([skill.getAttribute("href"), skill.getAttribute("target")]).toEqual(["/settings/skills", "_blank"]);
  expect([tool.getAttribute("href"), tool.getAttribute("target")]).toEqual(["/settings/tools", "_blank"]);
  expect(skill.textContent).toContain("opens in a new tab");
});

test("a save sends what the person changed with its value as read, never the rights they left alone", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount(agent);
  await user.type(await screen.findByLabelText("Description"), "Helps.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  const sent = fake.agents.update.mock.calls[0]![0];
  expect(sent).toMatchObject({ id: "agent_1", description: "Helps.", read: { description: "", systemPrompt: "", harnessId: "harness_1" } });
  for (const left of ["bundles", "dataTables", "selfLearning", "consultMode", "consults", "escalations", "model"]) expect(sent, left).not.toHaveProperty(left);
});

test("after a save, the next one is read from what the server kept: a name it trimmed included", async () => {
  fake.agents.update.mockResolvedValue(agent);
  const user = mount({ ...agent, builtIn: undefined, name: "Writer" });
  const name = await screen.findByLabelText("Name");
  await user.clear(name);
  await user.type(name, "Editor ");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await user.type(screen.getByLabelText("Description"), "Helps.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ name: "Editor", read: { name: "Writer" } });
  expect(fake.agents.update.mock.calls[1]![0]).toMatchObject({ name: "Editor", read: { name: "Editor", description: "" } });
});

test("how a tool's action was used shows once its counts are read: nothing of it while they load, nor when they can't be read", async () => {
  const last30Days = { asked: 2, allowed: 1, declined: 1, people: 1, ran: 0 };
  const read = [
    { toolId: "tool_mail", name: "Mail", actions: [{ name: "send", description: "", readOnly: false, permission: "ask" as const, last30Days, limits: null }] },
  ];
  const shown = { ...agent, tools: [{ toolId: "tool_mail", name: "Mail", explicit: true, lockedBy: [] }] } as unknown as Agent;
  // `mount` sets the read's answer as it renders, so each is set after it and read again.
  const again = async (answer: Promise<typeof read>) => {
    mount(shown);
    cleanup();
    fake.agents.toolAsk.mockReturnValue(answer);
    render(
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AgentEditor agent={shown} />
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: "Remove Mail" });
  };
  let arrive!: (list: typeof read) => void;
  await again(new Promise((resolve) => (arrive = resolve)));
  expect(screen.queryByText(/30 days/)).toBeNull();
  arrive(read);
  expect(await screen.findByText("Asked 2 times in 30 days: 1 allowed, 1 declined, by 1 person.")).toBeTruthy();
  cleanup();
  await again(Promise.reject(refused("INTERNAL_SERVER_ERROR", "Failed")));
  await vi.waitFor(() => expect(fake.agents.toolAsk.mock.settledResults.at(-1)?.type).toBe("rejected"));
  expect(screen.queryByText(/30 days/)).toBeNull();
});

test("an agent's accounts: each shared one by name, and the private one as that of the person it works for", async () => {
  const row = (id: string, name: string, signInMode: "shared" | "private") => ({
    id,
    name,
    serverName: name.replace(" (private)", ""),
    plugin: null,
    signInMode,
    actions: [],
  });
  const writer = {
    ...agent,
    builtIn: undefined,
    name: "Writer",
    tools: [
      { toolId: "t_shared", name: "support@", explicit: true },
      { toolId: "t_private", name: "Gmail (private)", explicit: true },
      { toolId: "t_diary", name: "Calendar (private)", explicit: true },
    ],
  };
  // `mount` lists no tools: the list it fetched is set, and the editor mounted again.
  mount(writer as unknown as Agent);
  fake.tools.list.mockResolvedValue([
    row("t_shared", "support@", "shared"),
    row("t_private", "Gmail (private)", "private"),
    row("t_diary", "Calendar (private)", "private"),
    row("t_other", "sales@", "shared"),
  ] as never);
  cleanup();
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentEditor agent={writer as unknown as Agent} />
    </QueryClientProvider>,
  );
  const list = (await screen.findByRole("heading", { name: "Tools" })).closest("section")!;
  expect(await within(list).findByText("support@")).toBeTruthy();
  for (const tool of ["Gmail", "Calendar"]) {
    const name = `${tool}: the private account of the person it works for`;
    expect(within(list).getByText(name)).toBeTruthy();
    expect(within(list).getByRole("button", { name: `Remove ${name}` })).toBeTruthy();
  }
  expect(within(list).queryByText("Gmail (private)")).toBeNull();
});

test("what an agent does after a consult is offered only for one that changes the workspace, as saved, and each choice saves at once", async () => {
  const user = mount({ ...agent, builtIn: undefined, keepsOwnSettings: false });
  const group = await screen.findByRole("group", { name: "After consulting an agent that can't change the workspace" });
  const keepAsking = within(group).getByRole<HTMLInputElement>("radio", { name: "Keep asking" });
  expect(keepAsking.checked).toBe(true);
  fake.agents.setConsultSteering.mockResolvedValue({ ok: true });
  await user.click(within(group).getByRole("radio", { name: "Keep its own settings" }));
  expect(fake.agents.setConsultSteering.mock.calls[0]![0]).toEqual({ agentId: "agent_1", keepsOwnSettings: true });
  cleanup();
  mount({ ...agent, builtIn: undefined, bundles: ["data"], keepsOwnSettings: false } as unknown as Agent);
  expect(await screen.findByLabelText("Name")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "After consulting an agent that can't change the workspace" })).toBeNull();
});
