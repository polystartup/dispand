// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { cliHarness, cloudHarness } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children, useNavigate: () => vi.fn() }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner", permissions: permissionsAt("owner") } }),
}));
const { AgentEditor } = await import("./AgentEditor.tsx");
type Agent = NonNullable<Parameters<typeof AgentEditor>[0]["agent"]>;
type Preview = import("../../test/fake-api.ts").Outputs["agents"]["previewRule"];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

beforeEach(() => {
  fake.spending.agent.mockResolvedValue({ budget: null, jobLimit: { cents: null, workspaceCents: 500 }, others: [] } as never);
});

// Mia's workspace: Codex on xyz (her subscription) and the Anthropic and OpenAI APIs.
// The fixture types a CLI harness as Claude Code; this one is Codex.
const codex = { ...cliHarness({ id: "h_xyz", name: "Codex on xyz", runnerId: "runner_xyz" }), kind: "codex" } as unknown as ReturnType<typeof cliHarness>;
const anthropic = cloudHarness({ id: "h_anthropic", name: "Anthropic API", kind: "anthropic" });
const openai = cloudHarness({ id: "h_openai", name: "OpenAI API", kind: "openai" });
const row = (
  harness: { id: string; name: string; kind: Preview["rows"][number]["kind"] },
  model: string | null,
  billing: "user" | "workspace",
  blocked: Preview["rows"][number]["blocked"] = null,
) => ({
  harnessId: harness.id,
  harnessName: harness.name,
  kind: harness.kind,
  model,
  billing,
  blocked,
});

const agent = {
  id: "agent_1",
  name: "Clerk",
  description: "",
  harnessId: codex.id,
  systemPrompt: "",
  bundles: [],
  dataTables: "all",
  skills: [],
  tools: [],
  consults: [],
  selfLearning: [],
  plugin: null,
  modelRule: null,
} as unknown as Agent;

function mount(shown: Agent | null = agent) {
  fake.harnesses.list.mockResolvedValue([codex, anthropic, openai]);
  fake.harnesses.models.mockResolvedValue([]);
  fake.skills.list.mockResolvedValue([]);
  fake.tools.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.agents.people.mockResolvedValue([]);
  fake.agents.toolAsk.mockResolvedValue([]);
  fake.agents.cliRules.mockResolvedValue([]);
  fake.agents.nativePlugins.mockResolvedValue([]);
  fake.agents.update.mockImplementation(async (input) => ({ ...shown, ...input }) as never);
  fake.plugins.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentEditor agent={shown ?? undefined} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const tag = (group: string, name: string) => within(screen.getByRole("group", { name: group })).getByRole("button", { name });
const lastRule = () => fake.agents.previewRule.mock.calls.at(-1)![0].rule;

test("Frontier matches every connection offering one, says the workspace budget applies, and announces the count", async () => {
  fake.agents.previewRule.mockResolvedValue({
    rows: [row(codex, "gpt-6.3-astra", "user", "busy"), row(anthropic, "claude-fable-5-2", "workspace"), row(openai, "gpt-6.3-astra", "workspace")],
    connect: [],
    missing: [],
  });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  expect(screen.getByText("Select a tag to find matching models.").getAttribute("role")).toBe("status");
  await user.click(tag("Class", "Frontier"));
  expect(lastRule()).toMatchObject({ class: ["frontier"], provider: [], billing: [], harness: [] });
  const count = await screen.findByText("3 matches");
  expect(count.getAttribute("aria-live")).toBe("polite");
  expect(screen.getByText("· 2 available")).toBeTruthy();
  expect(screen.getByText("claude-fable-5-2 via Anthropic API")).toBeTruthy();
  expect(screen.getByText("A matching API can use the workspace budget if no subscription is available.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /3 matches/ }));
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    expect.stringMatching(/gpt-6.3-astra.*Codex on xyz.*Your subscription.*Busy/),
    expect.stringMatching(/claude-fable-5-2.*Anthropic API.*Workspace budget.*Available/),
    expect.stringMatching(/gpt-6.3-astra.*OpenAI API.*Workspace budget.*Available/),
  ]);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({
    id: agent.id,
    modelRule: { v: 1, class: ["frontier"], effort: null },
    read: { modelRule: null },
  });
});

test("Frontier or Premium from Anthropic: OR inside a group, AND across groups", async () => {
  fake.agents.previewRule.mockResolvedValue({ rows: [row(anthropic, "claude-fable-5-2", "workspace")], connect: [], missing: [] });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Frontier"));
  await user.click(tag("Provider", "Anthropic"));
  expect(lastRule()).toMatchObject({ class: ["frontier"], provider: ["anthropic"] });
  await user.click(tag("Class", "Premium"));
  expect(lastRule()).toMatchObject({ class: ["frontier", "premium"], provider: ["anthropic"] });
  expect(tag("Class", "Premium").getAttribute("aria-pressed")).toBe("true");
  expect(await screen.findByText("1 match")).toBeTruthy();
  expect(screen.getByText("API calls count toward the workspace budget.")).toBeTruthy();
});

test("Economy on a user subscription the viewer hasn't connected offers to set it up on the runner", async () => {
  fake.agents.previewRule.mockResolvedValue({ rows: [], connect: [{ harnessId: codex.id, harnessName: codex.name, runnerId: "runner_xyz" }], missing: [] });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Economy"));
  await user.click(tag("Billing", "Own subscription or key"));
  expect(lastRule()).toMatchObject({ class: ["economy"], billing: ["user"] });
  expect(await screen.findByRole("heading", { name: "Connect your subscription on a runner" })).toBeTruthy();
  expect(screen.getByText("Set up on Codex on xyz")).toBeTruthy();
});

test("a harness whose runner lacks a copy of a runner tool is named, with the tool", async () => {
  fake.agents.previewRule.mockResolvedValue({
    rows: [row(anthropic, "claude-fable-5-2", "workspace")],
    connect: [],
    missing: [{ harnessId: codex.id, harnessName: "Codex on xyz", tools: ["notes"] }],
  });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Frontier"));
  expect(await screen.findByText("Not on Codex on xyz: notes has no copy on its runner.")).toBeTruthy();
});

test("a new agent on Match tags is created without picking a harness: it names the workspace's first", async () => {
  fake.agents.previewRule.mockResolvedValue({ rows: [row(anthropic, "claude-fable-5-2", "workspace")], connect: [], missing: [] });
  fake.agents.create.mockResolvedValue({ id: "agent_new" } as never);
  const user = mount(null);
  await user.type(await screen.findByLabelText("Name"), "Writer");
  await user.click(screen.getByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Frontier"));
  await screen.findByText("1 match");
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(fake.agents.create).toHaveBeenCalled());
  expect(fake.agents.create.mock.calls[0]![0]).toMatchObject({ harnessId: codex.id, modelRule: { class: ["frontier"] } });
});

test("a harness tag, the reasoning and Clear tags: an all-empty rule can't be saved, and Fixed comes back as it was", async () => {
  fake.agents.previewRule.mockResolvedValue({ rows: [row(codex, null, "user")], connect: [], missing: [] });
  const user = mount({ ...agent, modelRule: { v: 1, class: [], provider: [], billing: [], harness: [codex.id], effort: null } } as unknown as Agent);
  expect(await screen.findByText("Codex on xyz", { selector: "button *, button" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Match tags" }).getAttribute("aria-pressed")).toBe("true");
  expect(await screen.findByText("CLI default via Codex on xyz")).toBeTruthy();
  expect(
    screen.getByText(
      "Work you start uses your own subscriptions or Private model keys, and a schedule its owner's; a schedule set to run on the workspace model key matches nothing. If they're all busy, the run waits.",
    ),
  ).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Clear tags" }));
  expect(screen.getByText("Select a tag to find matching models.").getAttribute("role")).toBe("status");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  await user.click(tag("Harness", "Codex on xyz"));
  await user.click(screen.getByRole("button", { name: "Fixed" }));
  expect(screen.queryByRole("group", { name: "Class" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fake.agents.update).toHaveBeenCalled());
  expect(fake.agents.update.mock.calls[0]![0]).toMatchObject({ modelRule: null, harnessId: codex.id });
  // Back to Match tags: the tags chosen before come back.
  await user.click(screen.getByRole("button", { name: "Match tags" }));
  expect(tag("Harness", "Codex on xyz").getAttribute("aria-pressed")).toBe("true");
});

test("Preview chat says where a conversation started now would stay, or that it would wait", async () => {
  fake.agents.previewRule.mockResolvedValue({ rows: [row(codex, "gpt-6.1-terra", "user", "busy")], connect: [], missing: [] });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Economy"));
  await screen.findByText("Waiting for a match");
  await user.click(screen.getByRole("button", { name: "Preview chat" }));
  const dialog = await screen.findByRole("dialog", { name: "Chat with Clerk" });
  expect(
    within(dialog).getByText("No matching connection can take it right now: busy, offline or signed out. A conversation started now would wait until one can."),
  ).toBeTruthy();
});

test("a preview that fails says so and tries again, rather than telling the person to change their tags", async () => {
  fake.agents.previewRule
    .mockRejectedValueOnce(new Error("down"))
    .mockResolvedValue({ rows: [row(anthropic, "claude-fable-5-2", "workspace")], connect: [], missing: [] });
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Match tags" }));
  await user.click(tag("Class", "Frontier"));
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't check what these tags match.");
  expect(screen.queryByText("No matching models. Change a group or remove a tag.")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("1 match")).toBeTruthy();
});
