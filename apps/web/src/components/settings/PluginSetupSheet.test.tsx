// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { say } from "@dispand/domain/messages/index.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { cliHarness, cloudHarness, runnerRow } = await import("../../test/fixtures.ts");
const { PluginSetupSheet } = await import("./PluginSetupSheet.tsx");
const { orpc } = await import("../../lib/api.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const plugin = {
  id: "plugin_1",
  name: "law-firm",
  definitions: {
    primitives: [
      { name: "Clients", setUp: true },
      { name: "Matters", setUp: false },
    ],
    agents: [],
    triggers: [],
  },
};

function mount(p: object = plugin, client = createQueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <PluginSetupSheet plugin={p as never} onClose={() => undefined} />
    </QueryClientProvider>,
  );
}

test("every table is ticked, what is missing is shown as a proposal's items, a stopped run says what stopped it, and the lists it changes are read again", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.setupPreview.mockResolvedValue({
    reviewed: "reviewed-setup",
    items: [
      { tool: "tables_create", input: { name: "Matters" }, used: false, pending: false, failed: false, refs: [], creates: "table", createdId: null },
      {
        tool: "fields_create",
        input: { tableId: { $item: 0 }, name: "Clients", type: "reference", referencesTableId: "tbl_1" },
        used: false,
        pending: false,
        failed: false,
        refs: ["tableId", "referencesTableId"],
        creates: "field",
        createdId: null,
      },
    ],
    names: { tbl_1: { kind: "table", name: "Clients" } },
    waiting: [{ definition: "field:Matters.Name", reason: say("plugins.setup.waiting.nameField") }],
    offers: [],
  });
  fake.plugins.setUp.mockResolvedValue({
    outcomes: [
      { $item: 0, tool: "tables_create", from: "primitive:Matters", outcome: "refused", error: { text: "A table is already called “Matters”" } },
      { $item: 1, tool: "fields_create", from: "field:Matters.Clients", outcome: "not made" },
    ],
    waiting: [],
  });
  const client = createQueryClient();
  // One list of each kind a setup can change (a picked server becomes a tool), read before it.
  const lists = [
    orpc.plugins.list.queryKey(),
    orpc.tables.list.queryKey(),
    orpc.agents.list.queryKey(),
    orpc.tools.list.queryKey(),
    orpc.triggers.list.queryKey({ input: { agentId: "agent_1" } }),
  ];
  for (const key of lists) client.setQueryData(key, []);
  mount(plugin, client);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Clients/ }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Matters/ }).checked).toBe(true);
  const items = await screen.findByRole("list", { name: "What is proposed" });
  expect(fake.plugins.setupPreview.mock.calls[0]![0]).toEqual({ id: "plugin_1", pick: { primitives: ["Clients", "Matters"] } });
  expect(items.textContent).toContain("Create a table");
  expect(items.textContent).toContain("the new table “Matters” (item 1)");
  expect(items.textContent).toContain("Clients");
  expect(screen.getByRole("list", { name: "Not made" }).textContent).toContain("Every table has a Name field already");

  await userEvent.click(screen.getByRole("button", { name: "Set up" }));
  expect(fake.plugins.setUp.mock.calls[0]![0]).toEqual({ id: "plugin_1", pick: { primitives: ["Clients", "Matters"] }, reviewed: "reviewed-setup" });
  const made = await screen.findByRole("region", { name: "What was made" });
  expect(made.textContent).toContain("Table Matters: refused");
  expect(made.textContent).toContain("A table is already called “Matters”");
  expect(made.textContent).toContain("Field Matters.Clients: not made");
  expect(made.textContent).toContain("set up again");
  for (const key of lists) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
});

test("agents not set up yet are ticked, each on the first harness of the kind it is written for, and their outcomes read as agents", async () => {
  fake.harnesses.list.mockResolvedValue([cliHarness({ id: "harness_cli", name: "Claude Code" }), cloudHarness({ id: "harness_cloud", name: "Claude API" })]);
  fake.plugins.setupPreview.mockResolvedValue({
    reviewed: "reviewed-agents",
    items: [
      {
        tool: "agents_create",
        input: { name: "Drafting", harnessId: "harness_cloud" },
        used: false,
        pending: false,
        failed: false,
        refs: ["harnessId"],
        creates: "agent",
        createdId: null,
      },
    ],
    names: {},
    waiting: [],
    offers: [],
  });
  fake.plugins.setUp.mockResolvedValue({
    outcomes: [{ $item: 0, tool: "agents_create", from: "agent:Drafting", outcome: "made", id: "agent_1" }],
    waiting: [],
  });
  mount({
    ...plugin,
    definitions: {
      primitives: [],
      agents: [
        { name: "Intake", description: "Takes mail in.", harness: "cloud", selfLearning: [], setUp: true },
        { name: "Drafting", description: "Drafts replies.", harness: "cloud", selfLearning: ["agent"], setUp: false },
      ],
      triggers: [],
    },
  });
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Intake/ }).checked).toBe(false);
  expect(screen.getByRole("checkbox", { name: /Drafting/ }).closest("label")!.textContent).toContain("Learns into: agent");
  await screen.findByRole("list", { name: "What is proposed" });
  expect(fake.plugins.setupPreview.mock.calls.at(-1)![0]).toEqual({
    id: "plugin_1",
    pick: { primitives: [], agents: [{ name: "Drafting", harnessId: "harness_cloud" }] },
  });
  expect(screen.getByRole("combobox", { name: "Harness of Drafting" }).textContent).toContain("Claude API");

  await userEvent.click(screen.getByRole("button", { name: "Set up" }));
  expect((await screen.findByRole("region", { name: "What was made" })).textContent).toContain("Agent Drafting: made");
});

test("a trigger is offered with its agent, ticked, and leaves the pick when unticked or when its agent does", async () => {
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_cloud", name: "Claude API" })]);
  fake.plugins.setupPreview.mockResolvedValue({ reviewed: "r", items: [], names: {}, waiting: [], offers: [] });
  mount({
    ...plugin,
    definitions: {
      primitives: [],
      agents: [
        { name: "Intake", description: "", harness: "cloud", selfLearning: [], setUp: true },
        { name: "Drafting", description: "", harness: "cloud", selfLearning: [], setUp: false },
      ],
      triggers: [
        { name: "New email", agent: "intake", setUp: false },
        { name: "Research recorded", agent: "Drafting", setUp: false },
        { name: "Already there", agent: "Intake", setUp: true },
      ],
    },
  });
  const picks = () => (fake.plugins.setupPreview.mock.calls.at(-1)![0] as { pick: { triggers?: string[] } }).pick.triggers;
  // One for an agent made before, one for the agent ticked; the one already set up isn't offered.
  expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: /New email/ })).checked).toBe(true);
  expect(screen.getByRole("checkbox", { name: /Research recorded/ }).closest("label")!.textContent).toContain("Starts Jobs of Drafting");
  expect(screen.queryByRole("checkbox", { name: /Already there/ })).toBeNull();
  await vi.waitFor(() => expect(picks()).toEqual(["New email", "Research recorded"]));
  await userEvent.click(screen.getByRole("checkbox", { name: /New email/ }));
  await vi.waitFor(() => expect(picks()).toEqual(["Research recorded"]));
  // The agent's own box: the trigger's says "Starts Jobs of Drafting" too.
  await userEvent.click(screen.getAllByRole("checkbox", { name: /Drafting/ })[0]!);
  expect(screen.queryByRole("checkbox", { name: /Research recorded/ })).toBeNull();
});

test("a server of the plugin that isn't a tool yet is offered with its address, unticked, and is picked alone when ticked", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.setupPreview.mockResolvedValue({ reviewed: "r", items: [], names: {}, waiting: [], offers: [] });
  mount({
    ...plugin,
    definitions: { primitives: [], agents: [], triggers: [] },
    available: {
      skills: [],
      agents: [],
      mcpServers: [
        { name: "case-law", type: "http", settings: [], url: "https://case-law.example.com/mcp" },
        { name: "tenant", type: "http", settings: ["TENANT"], url: "https://x.example/${TENANT}/mcp" },
        { name: "local", type: "stdio", settings: [] },
      ],
    },
  });
  const server = screen.getByRole<HTMLInputElement>("checkbox", { name: /case-law/ });
  // Ticked only once its address is seen; one that needs a setting or runs on a machine isn't added from here.
  expect(server.checked).toBe(false);
  expect(server.closest("label")!.textContent).toContain("https://case-law.example.com/mcp");
  expect(screen.queryByRole("checkbox", { name: /tenant/ })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: /local/ })).toBeNull();
  expect(fake.plugins.setupPreview).not.toHaveBeenCalled();
  await userEvent.click(server);
  await vi.waitFor(() =>
    expect(fake.plugins.setupPreview.mock.calls.at(-1)![0]).toEqual({ id: "plugin_1", pick: { primitives: [], servers: [{ name: "case-law" }] } }),
  );
});

test("a standard plugin's stdio server is offered with its command, and picked with the runner it runs on", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_1", name: "Workstation" })]);
  fake.plugins.setupPreview.mockResolvedValue({ reviewed: "r", items: [], names: {}, waiting: [], offers: [] });
  mount({
    ...plugin,
    definitions: { primitives: [], agents: [], triggers: [] },
    available: { skills: [], agents: [], mcpServers: [{ name: "notes", type: "stdio", settings: [], entry: { command: "./server.mjs", args: ["--stdio"] } }] },
  });
  const user = userEvent.setup();
  const server = screen.getByRole<HTMLInputElement>("checkbox", { name: /notes/ });
  expect(server.closest("label")!.textContent).toContain("./server.mjs --stdio");
  await user.click(server);
  await vi.waitFor(() =>
    expect(fake.plugins.setupPreview.mock.calls.at(-1)![0]).toEqual({ id: "plugin_1", pick: { primitives: [], servers: [{ name: "notes" }] } }),
  );
  await user.click(screen.getByRole("combobox", { name: "The runner notes runs on" }));
  await user.click(await screen.findByRole("option", { name: "Workstation" }));
  await vi.waitFor(() =>
    expect(fake.plugins.setupPreview.mock.calls.at(-1)![0]).toEqual({
      id: "plugin_1",
      pick: { primitives: [], servers: [{ name: "notes", runnerId: "runner_1" }] },
    }),
  );
});

test("a tool the setup adds is offered, ticked, to each agent whose template asks for it, and goes only to those left ticked", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.setupPreview.mockResolvedValue({
    reviewed: "r",
    items: [{ tool: "tables_create", input: { name: "Matters" }, used: false, pending: false, failed: false, refs: [], creates: "table", createdId: null }],
    names: {},
    waiting: [],
    offers: [
      {
        tool: "case-law",
        agents: [
          { id: "agent_1", name: "Intake" },
          { id: "agent_2", name: "Intake, Paris" },
        ],
      },
    ],
  });
  fake.plugins.setUp.mockResolvedValue({ outcomes: [], waiting: [] });
  mount();
  const offers = await screen.findByRole("region", { name: "Give to the agents that ask for it" });
  expect(offers.textContent).toContain("case-law, which their template asks for");
  await userEvent.click(screen.getByRole("checkbox", { name: /Intake, Paris/ }));
  await userEvent.click(screen.getByRole("button", { name: "Set up" }));
  expect(fake.plugins.setUp.mock.calls[0]![0]).toMatchObject({ give: [{ tool: "case-law", agentId: "agent_1" }] });
});
