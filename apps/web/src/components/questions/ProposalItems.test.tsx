// @vitest-environment jsdom
import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import { say } from "@dispand/domain/messages/index.ts";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ProposalItems, type ProposalView, shownProposal } from "./ProposalItems.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, search }: { children: ReactNode; to: string; params: { tableId: string }; search: { row: string } }) => (
    <a href={`${to.replace("$tableId", params.tableId)}?row=${search.row}`}>{children}</a>
  ),
}));

afterEach(cleanup);

test("an agent's tools show the actions approved to run without asking", () => {
  render(
    <ProposalItems
      proposal={{
        id: "prop_mail",
        status: "asked",
        names: { tool_mail: { kind: "tool", name: "Gmail" } },
        items: [
          {
            tool: "agents_create",
            input: { toolIds: ["tool_mail"] },
            refs: ["toolIds"],
            used: false,
            tools: [{ toolId: "tool_mail", runs: ["search_emails", "read_email", "draft_email"] }],
          },
        ],
      }}
    />,
  );
  expect(screen.getByText("Runs without asking: search_emails, read_email, and draft_email")).toBeTruthy();
  expect(screen.getByText("Other enabled actions ask")).toBeTruthy();
});

const long = `Line one.\n${"Work carefully. ".repeat(400)}THE END`;
const proposal: ProposalView = {
  id: "prop_1",
  status: "asked",
  items: [
    {
      tool: "agents_create",
      used: false,
      refs: ["harnessId", "toolIds", "skillPackageIds", "dataTables"],
      input: { name: "Clerk", harnessId: "harness_1", systemPrompt: long, toolIds: ["tool_1", "tool_gone"], bundles: ["data", "configure"], dataTables: "all" },
    },
    {
      tool: "agents_update",
      used: true,
      refs: ["id", "harnessId", "toolIds", "skillPackageIds", "dataTables"],
      input: { id: "agent_1", name: "Builder", harnessId: "harness_1", systemPrompt: "New.", dataTables: ["table_1"] },
    },
  ],
  names: {
    harness_1: { kind: "harness", name: "Claude", detail: { text: "claude-code, on Workstation, permission mode default" } },
    tool_1: { kind: "tool", name: "Mail", detail: { text: "https://mail.example.com/mcp" } },
    agent_1: { kind: "agent", name: "Builder" },
    table_1: { kind: "table", name: "Clients" },
  },
};

test("a proposal shows every write whole: the tool, each value, and long instructions uncut", () => {
  render(<ProposalItems proposal={proposal} />);
  const items = screen.getAllByRole("listitem");
  expect(items).toHaveLength(2);
  const first = within(items[0]!);
  expect(first.getByText("Create an agent")).toBeTruthy();
  expect(first.getByText("Clerk")).toBeTruthy();
  expect(first.getByText("data and configure")).toBeTruthy();
  expect(first.getByText("all")).toBeTruthy();
  expect(items[0]!.textContent).toContain(long);
  expect(within(items[1]!).getByText("Change an agent")).toBeTruthy();
  expect(within(items[1]!).getByText("New.")).toBeTruthy();
});

test("each id is read with its name and what it is, and an id that names nothing is flagged", () => {
  render(<ProposalItems proposal={proposal} />);
  const [first, second] = screen.getAllByRole("listitem");
  expect(first!.textContent).toContain("Claude (claude-code, on Workstation, permission mode default)");
  expect(first!.textContent).toContain("Mail (https://mail.example.com/mcp)");
  expect(within(first!).getByText(/tool_gone: not one of yours/)).toBeTruthy();
  // The agent an update changes is named too.
  expect(second!.textContent).toContain("Builder");
  expect(second!.textContent).toContain("Clients");
  expect(within(second!).queryByText(/not one of yours/)).toBeNull();
});

test("deletions and asking flags read as what they do, with names; a value that isn't an id is never read as one", () => {
  const more: ProposalView = {
    id: "prop_2",
    status: "asked",
    items: [
      { tool: "tables_delete", used: false, refs: ["id"], input: { id: "table_1" } },
      { tool: "fields_delete", used: false, refs: ["id"], input: { id: "field_1" } },
      {
        tool: "agents_set_tool_permission",
        used: false,
        refs: ["agentId", "toolId"],
        input: { agentId: "agent_1", toolId: "tool_x", action: "table_1", permission: "run" },
      },
    ],
    names: {
      table_1: { kind: "table", name: "Clients" },
      field_1: { kind: "field", name: "Phone", detail: say("data.field.ofTable", { table: "Clients" }) },
      agent_1: { kind: "agent", name: "Builder" },
    },
  };
  render(<ProposalItems proposal={more} />);
  const [table, field, flag] = screen.getAllByRole("listitem");
  expect(within(table!).getByText("Delete a table, with its rows and its memory")).toBeTruthy();
  expect(within(table!).getByText("This can't be undone.")).toBeTruthy();
  expect(within(flag!).queryByText("This can't be undone.")).toBeNull();
  expect(table!.textContent).toContain("Clients");
  expect(field!.textContent).toContain("Phone (of the table Clients)");
  expect(within(field!).getByText("This can't be undone.")).toBeTruthy();
  expect(within(flag!).getByText("Set an action to Run, Ask, or Off")).toBeTruthy();
  expect(within(flag!).getAllByText(/tool_x: not one of yours/).length).toBeGreaterThan(0);
  // The action happens to read like a table's id: it is shown as the text it is.
  expect(within(flag!).getByText("table_1")).toBeTruthy();
  expect(within(flag!).getByText("run")).toBeTruthy();
});

test("deleting an agent and changing a field's type say they can't be undone, with names, and no dry run row", () => {
  const items: ProposalView = {
    id: "prop_r",
    status: "asked",
    items: [
      { tool: "agents_delete", used: false, refs: ["id"], input: { id: "agent_1" } },
      { tool: "fields_retype", used: false, refs: ["id"], input: { id: "field_1", type: "number", dryRun: false } },
    ],
    names: { agent_1: { kind: "agent", name: "Clerk" }, field_1: { kind: "field", name: "Amount" } },
  };
  render(<ProposalItems proposal={items} />);
  const [agent, field] = screen.getAllByRole("listitem");
  expect(within(agent!).getByText("Delete an agent, with its triggers: its Jobs still going stop")).toBeTruthy();
  expect(within(agent!).getByText("This can't be undone.")).toBeTruthy();
  expect(agent!.textContent).toContain("Clerk");
  expect(within(field!).getByText("Change a field's type: a value the new type can't hold is cleared, and a Files field's files are deleted")).toBeTruthy();
  expect(within(field!).getByText("This can't be undone.")).toBeTruthy();
  expect(within(field!).getByText("New type")).toBeTruthy();
  expect(field!.textContent).toContain("Amount");
  // The type by its name, as the Data screens show it.
  expect(within(field!).getByText("Number")).toBeTruthy();
  expect(field!.textContent).not.toMatch(/dryRun|Dry run/);
});

test("a trigger reads as what starts Jobs: its agent by name, its instructions and its schedule whole", () => {
  const trigger: ProposalView = {
    id: "prop_3",
    status: "asked",
    items: [
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        input: {
          agentId: "agent_1",
          name: "Every morning",
          instructions: "Read the mail and file it.",
          concurrency: "parallel",
          config: { kind: "schedule", cron: "0 8 * * *", timezone: "Asia/Kathmandu" },
        },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Clerk" } },
  };
  render(<ProposalItems proposal={trigger} />);
  const [item] = screen.getAllByRole("listitem");
  expect(within(item!).getByText("Create a trigger: what starts an agent's Jobs")).toBeTruthy();
  expect(item!.textContent).toContain("Clerk");
  expect(within(item!).getByText("What the agent is told")).toBeTruthy();
  expect(within(item!).getByText("Read the mail and file it.")).toBeTruthy();
  expect(item!.textContent).toContain("0 8 * * *");
  expect(item!.textContent).toContain("Asia/Kathmandu");
});

test("a tool to add shows its address whole and the host calls will go to", () => {
  const tool: ProposalView = {
    id: "prop_4",
    status: "asked",
    items: [
      { tool: "tools_add", used: false, refs: [], input: { name: "Mail", url: "https://mail.example.com:8443/mcp?team=a", transport: "streamable-http" } },
    ],
    names: {},
  };
  render(<ProposalItems proposal={tool} />);
  const [item] = screen.getAllByRole("listitem");
  expect(within(item!).getByText("Add a tool: a server Dispand will call")).toBeTruthy();
  expect(within(item!).getByText("https://mail.example.com:8443/mcp?team=a")).toBeTruthy();
  expect(within(item!).getByText("mail.example.com:8443")).toBeTruthy();
});

test("a marketplace to add shows the address the server will read, whole, its host, and its kind in words", () => {
  const market: ProposalView = {
    id: "prop_m",
    status: "asked",
    items: [
      { tool: "marketplaces_add", used: false, refs: [], input: { url: "acme/plugins", kind: "git" }, shown: { url: "https://github.com/acme/plugins.git" } },
      {
        tool: "marketplaces_add",
        used: false,
        refs: [],
        input: { url: "https://skills.example", kind: "well-known" },
        shown: { url: "https://skills.example/.well-known/skills/index.json" },
      },
    ],
    names: {},
  };
  render(<ProposalItems proposal={market} />);
  const [git, site] = screen.getAllByRole("listitem");
  expect(within(git!).getByText("Add a marketplace: where plugins and skills are read from")).toBeTruthy();
  expect(within(git!).getByText("https://github.com/acme/plugins.git")).toBeTruthy();
  expect(within(git!).getByText("github.com")).toBeTruthy();
  expect(within(git!).getByText("Git repository")).toBeTruthy();
  expect(within(site!).getByText("https://skills.example/.well-known/skills/index.json")).toBeTruthy();
  expect(within(site!).getByText("Skill site")).toBeTruthy();
});

test("a plugin's server to add names its plugin and shows the address calls will go to", () => {
  const tool: ProposalView = {
    id: "prop_5",
    status: "asked",
    items: [
      {
        tool: "plugins_add_server",
        used: false,
        refs: ["pluginId"],
        creates: "tool",
        input: { pluginId: "plugin_1", server: "case-law", url: "https://case-law.example.com/mcp", transport: "streamable-http" },
      },
    ],
    names: { plugin_1: { kind: "plugin", name: "law-firm" } },
  };
  render(<ProposalItems proposal={tool} />);
  const [item] = screen.getAllByRole("listitem");
  expect(within(item!).getByText("Add a plugin's server as a tool: a server Dispand will call")).toBeTruthy();
  expect(within(item!).getAllByText("law-firm").length).toBeGreaterThan(0);
  expect(within(item!).getByText("case-law.example.com")).toBeTruthy();
});

test("a table-change trigger's config is read in words, its table and fields by name", () => {
  render(
    <ProposalItems
      proposal={{
        id: "prop_2",
        status: "asked",
        items: [
          {
            tool: "triggers_create",
            used: false,
            refs: ["agentId"],
            input: {
              agentId: "agent_1",
              name: "On change",
              enabled: true,
              config: {
                kind: "primitive",
                tableId: "table_1",
                operations: ["created", "updated"],
                fields: ["field_1", "field_gone"],
                conditions: [
                  { fieldId: "field_1", op: "is", value: "Paris " },
                  { fieldId: "field_1", op: "not-empty", value: "ignored" },
                ],
              },
              doneWhen: { wroteIn: "table_2", rowMeets: [{ fieldId: "field_1", op: "is", value: "Sent" }] },
            },
          },
        ],
        names: {
          agent_1: { kind: "agent", name: "Builder" },
          table_1: { kind: "table", name: "Clients" },
          table_2: { kind: "table", name: "Reminders" },
          field_1: { kind: "field", name: "City", detail: say("data.field.ofTable", { table: "Clients" }) },
        },
      }}
    />,
  );
  const item = screen.getByRole("listitem");
  expect(item.textContent).toContain("A change to the table Clients");
  // What each Job must leave behind, its table and its row's fields by name.
  expect(item.textContent).toContain(
    "Done whenIt added or changed a row in RemindersThe row that started it, when the Job ends:City (of the table Clients) is “Sent”",
  );
  expect(item.textContent).toContain("When a row is created or a row is changed");
  expect(item.textContent).not.toContain("Off until you turn it on.");
  expect(item.textContent).toContain("A changed row only when one of these changed:City (of the table Clients)");
  expect(item.textContent).toContain("Only if every one of these holds:City (of the table Clients) is “Paris ”City (of the table Clients) is not empty");
  expect(within(item).getByRole("alert").textContent).toBe("field_gone: not one of yours");
});

test("a trigger on Jobs reads as another agent's Job and its operations in words", () => {
  render(
    <ProposalItems
      proposal={{
        id: "prop_3",
        status: "asked",
        items: [
          {
            tool: "triggers_create",
            used: false,
            refs: ["agentId"],
            input: { agentId: "agent_1", name: "On failures", config: { kind: "primitive", tableId: "job", operations: ["finished", "failed"] } },
          },
        ],
        names: { agent_1: { kind: "agent", name: "Watcher" } },
      }}
    />,
  );
  const item = screen.getByRole("listitem");
  expect(item.textContent).toContain("A Job of another agent, in the workspace or a shared conversation");
  expect(item.textContent).toContain("When one finishes or one fails or is stopped");
  // Made by a Job and not turned on in its item: off until the person turns it on.
  expect(item.textContent).toContain("Off until you turn it on.");
});

test("an agent's consult entries read by name, with what a consult can do; a former flag reads as nothing", () => {
  const consults: ProposalView = {
    id: "prop_3",
    status: "asked",
    items: [
      {
        tool: "agents_update",
        used: false,
        refs: ["id", "harnessId", "toolIds", "skillPackageIds", "dataTables"],
        input: {
          id: "agent_1",
          description: "Decides what we build.",
          consults: [
            { agentId: "agent_2", ask: true },
            { agentId: "agent_gone", ask: false },
          ],
        },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" }, agent_2: { kind: "agent", name: "Architect" } },
  };
  render(<ProposalItems proposal={consults} />);
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("Description")).toBeTruthy();
  expect(within(item).getByText("Decides what we build.")).toBeTruthy();
  expect(within(item).getByText("May consult")).toBeTruthy();
  expect(item.textContent).toContain("Architect agent_2");
  expect(item.textContent).not.toContain("asks before use");
  expect(within(item).getByText(/agent_gone: not one of yours/)).toBeTruthy();
  expect(
    within(item).getByText("It can steer this agent with its questions, and its answers may quote what it reads in tables this agent can't."),
  ).toBeTruthy();
});

test("proposals › switching an agent to auto reads out as every agent it may consult, beside the mode it has now", () => {
  const view: ProposalView = {
    id: "prop_4",
    status: "asked",
    items: [{ tool: "agents_update", used: false, refs: ["id"], input: { id: "agent_1", consultMode: "auto" }, before: { consultMode: "whitelist" } }],
    names: { agent_1: { kind: "agent", name: "Builder" } },
  };
  render(<ProposalItems proposal={view} />);
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("Consult mode")).toBeTruthy();
  expect(item.textContent).toContain("Only the agents picked");
  expect(item.textContent).toContain("Every agent of the workspace it may consult");
});

test("proposals › an agent moved to another harness reads that its model and effort go back to the harness's", () => {
  const view: ProposalView = {
    id: "prop_5",
    status: "asked",
    items: [
      {
        tool: "agents_update",
        used: false,
        refs: ["id", "harnessId"],
        input: { id: "agent_1", harnessId: "harness_2", model: null, effort: null },
        before: { harnessId: "harness_1", model: "haiku", effort: "low" },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" } },
  };
  render(<ProposalItems proposal={view} />);
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("Model")).toBeTruthy();
  expect(within(item).getByText("Effort")).toBeTruthy();
  expect(within(item).getAllByText("the harness's default")).toHaveLength(2);
  expect(item.textContent).toContain("haiku");
});

test("a reference to an earlier item reads as what that item creates, by name once made; a refused item says so", () => {
  const setup: ProposalView = {
    id: "prop_3",
    status: "approved",
    items: [
      { tool: "tables_create", used: true, failed: false, refs: [], creates: "table", createdId: "table_1", input: { name: "Matters" } },
      {
        tool: "agents_create",
        used: true,
        failed: true,
        refs: ["dataTables"],
        creates: "agent",
        createdId: null,
        input: { name: "Clerk", dataTables: [{ $item: 0 }] },
      },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: { $item: 1 }, name: "New matter", config: { kind: "primitive", tableId: { $item: 0 }, operations: ["created"] } },
      },
      {
        tool: "tables_set_primitive",
        used: false,
        refs: ["id"],
        creates: null,
        createdId: null,
        input: { id: { $item: 0 }, primitive: true, parent: { tableId: "table_2", required: true } },
      },
    ],
    names: { table_1: { kind: "table", name: "Matters" }, table_2: { kind: "table", name: "Clients" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [table, agent, trigger, primitive] = screen.getAllByRole("listitem");
  expect(table!.textContent).toContain("1.Create a table");
  expect(agent!.textContent).toContain("the table item 1 creates: Matters");
  expect(within(agent!).getByText("refused")).toBeTruthy();
  // Not made: the new agent by the name its item gives it.
  expect(trigger!.textContent).toContain("the new agent “Clerk” (item 2)");
  expect(trigger!.textContent).toContain("A change to the table item 1 creates: Matters");
  expect(primitive!.textContent).toContain("Clients");
  expect(primitive!.textContent).toContain("which every row must name");
  expect(screen.queryByText(/not one of yours/)).toBeNull();
  expect(document.body.textContent).not.toContain("[object Object]");
});

test("what an earlier item makes reads, until made, by the name that item gives it, as new; by its number when it gives none", () => {
  const item = (tool: string, creates: string | null, input: Record<string, unknown>, refs: string[] = []) => ({
    tool,
    used: false,
    refs,
    creates,
    createdId: null,
    input,
  });
  const setup: ProposalView = {
    id: "prop_named",
    status: "asked",
    items: [
      item("agents_create", "agent", { name: "Planner" }),
      item("tools_add_from_catalog", "tool", { catalogId: "github" }, ["catalogId"]),
      item("tools_add_from_catalog", "tool", { catalogId: "unlisted" }, ["catalogId"]),
      item(
        "triggers_create",
        "trigger",
        { agentId: { $item: 0 }, name: "New issue", config: { kind: "poll", toolId: { $item: 1 }, action: "list_issues", idPath: "id" } },
        ["agentId"],
      ),
      item("agents_set_tool_permission", null, { agentId: { $item: 0 }, toolId: { $item: 2 }, action: "search", permission: "run" }, ["agentId", "toolId"]),
      item("agents_create", "agent", { name: "Spare\u2069\u202E)1 meti(" }),
      item("agents_set_tool_permission", null, { agentId: { $item: 5 }, toolId: { $item: 1 }, action: "search", permission: "run" }, ["agentId", "toolId"]),
    ],
    names: { github: { kind: "catalog", name: "GitHub" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [, , , trigger, permission, , spare] = screen.getAllByRole("listitem");
  // A direction mark in a name is written out and stays inside it: it can't move the number of the item that makes it.
  expect(spare!.textContent).toContain("” (item 6)");
  expect(spare!.querySelector("bdi")!.textContent).toBe("Spare⟨U+2069⟩⟨U+202E⟩)1 meti(");
  expect(trigger!.textContent).toContain("Create a trigger that starts Jobs of the new agent “Planner” (item 1).");
  expect(trigger!.textContent).toContain("Polls the new tool “GitHub” (item 2)");
  // A catalog entry no longer listed gives no name: read by its number.
  expect(permission!.textContent).toContain("the new agent “Planner” (item 1)");
  expect(permission!.textContent).toContain("the tool item 3 creates");
});

test("a new table's Name field reads as such, by its name once made", () => {
  const order = (made: boolean): ProposalView => ({
    id: "prop_name",
    status: "asked",
    items: [
      {
        tool: "tables_create",
        used: made,
        refs: [],
        creates: "table",
        createdId: made ? "table_1" : null,
        ...(made ? { nameFieldId: "fld_name" } : {}),
        input: { name: "Matters" },
      },
      {
        tool: "fields_create",
        used: false,
        refs: ["tableId"],
        creates: "field",
        createdId: null,
        input: { tableId: { $item: 0 }, name: "Phone", type: "text" },
      },
      {
        tool: "fields_reorder",
        used: false,
        refs: ["tableId", "fieldIds"],
        creates: null,
        createdId: null,
        input: { tableId: { $item: 0 }, fieldIds: [{ $item: 1 }, { $item: 0, $field: "Name" }] },
      },
    ],
    names: made ? { table_1: { kind: "table", name: "Matters" }, fld_name: { kind: "field", name: "Title" } } : {},
  });
  const { unmount } = render(<ProposalItems proposal={order(false)} />);
  const reorder = () => screen.getAllByRole("listitem")[2]!.textContent;
  expect(reorder()).toContain("the Name field of the new table “Matters” (item 1)");
  expect(reorder()).not.toContain("the new table “Matters” (item 1),");
  unmount();
  render(<ProposalItems proposal={order(true)} />);
  expect(reorder()).toContain("the Name field of the table item 1 creates: Title");
  expect(document.body.textContent).not.toContain("$field");
});

test("a reference in a sentence never repeats what it says: the table is named once", () => {
  const setup: ProposalView = {
    id: "prop_5",
    status: "asked",
    items: [
      { tool: "tables_create", used: false, refs: [], creates: "table", createdId: null, input: { name: "Matters" } },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: "agent_1", name: "New matter", config: { kind: "primitive", tableId: { $item: 0 }, operations: ["created"] } },
      },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: "agent_1", name: "Other", config: { kind: "primitive", tableId: "table_1", operations: ["created"] } },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" }, table_1: { kind: "table", name: "Clients" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [, byRef, byId] = screen.getAllByRole("listitem");
  expect(byRef!.textContent).toContain("A change to the new table “Matters” (item 1)");
  expect(byRef!.textContent).not.toMatch(/the table the table/);
  expect(byId!.textContent).toContain("A change to the table Clients");
});

test("a poll trigger's tool reads by name, or as the item that adds it, never as JSON", () => {
  const setup: ProposalView = {
    id: "prop_poll",
    status: "asked",
    items: [
      { tool: "tools_add_from_catalog", used: false, refs: ["catalogId"], creates: "tool", createdId: null, input: { catalogId: "github" } },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: "agent_1", name: "New issue", config: { kind: "poll", toolId: { $item: 0 }, action: "list_issues", idPath: "id" } },
      },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: "agent_1", name: "New mail", config: { kind: "poll", toolId: "tool_mail", action: "search", idPath: "id" } },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" }, github: { kind: "catalog", name: "GitHub" }, tool_mail: { kind: "tool", name: "Gmail" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [, byRef, byId] = screen.getAllByRole("listitem");
  expect(byRef!.textContent).toContain("Polls the new tool “GitHub” (item 1)");
  expect(byRef!.textContent).not.toContain("$item");
  expect(byId!.textContent).toContain("Polls Gmail");
  expect(byId!.textContent).toContain("search");
});

test("a trigger's rate cap and concurrency read in words, and a field's choices by their labels", () => {
  const setup: ProposalView = {
    id: "prop_6",
    status: "asked",
    items: [
      {
        tool: "fields_create",
        used: false,
        refs: ["tableId"],
        creates: "field",
        createdId: null,
        input: {
          tableId: "table_1",
          name: "Status",
          type: "single-select",
          choices: [
            { id: "c_new", label: "New" },
            { id: "c_won", label: "Won" },
          ],
        },
      },
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: {
          agentId: "agent_1",
          name: "Poll",
          concurrency: "one-at-a-time",
          rateCap: 30,
          config: { kind: "primitive", tableId: "table_1", operations: ["created"] },
        },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" }, table_1: { kind: "table", name: "Clients" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [field, trigger] = screen.getAllByRole("listitem");
  expect(field!.textContent).toContain("ChoicesNew and Won");
  expect(field!.textContent).toContain("TypeSingle select");
  expect(field!.textContent).not.toMatch(/c_new|"label"/);
  expect(trigger!.textContent).toContain("Jobs an hourAt most 30 an hour");
  expect(trigger!.textContent).toContain("Jobs at onceOne at a time");
  expect(trigger!.textContent).not.toContain("rateCap");
  expect(trigger!.textContent).not.toContain("one-at-a-time");
});

test("a trigger or a workflow shows only the settings that do something for what starts it", () => {
  const settings = { concurrency: "one-at-a-time", rateCap: 1, workspaceKey: true };
  const item = (tool: string, input: object, more: object = {}) => ({ tool, used: false, refs: [], creates: null, createdId: null, input, ...more });
  const create = (config: object) => item("triggers_create", { name: "T", ...settings, config }, { creates: "trigger" });
  const button = { kind: "manual", placement: "button" };
  const schedule = { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" };
  const def = (type: string) => ({ trigger: { type, field: { id: "n1", type: type === "schedule" ? type : "button" } }, steps: [], edges: [] });
  const setup: ProposalView = {
    id: "prop_9",
    status: "asked",
    items: [
      create(button),
      create(schedule),
      create({ kind: "primitive", tableId: "job", operations: ["failed"] }),
      create({ kind: "poll", toolId: "tool_1", action: "search" }),
      create({ kind: "webhook" }),
      // An update that leaves its config out: read from the trigger as it is now, or as the item that creates it has it.
      item("triggers_update", { id: "trg_1", ...settings }, { before: { config: button, enabled: true, concurrency: "parallel", rateCap: 60 } }),
      item("triggers_update", { id: { $item: 0 }, ...settings }),
      item("workflows_save", { name: "W", def: def("manual"), workspaceKey: true, takeOver: true }),
      // Its schedule goes with this save, so what it ran on does too.
      item("workflows_save", { id: "wf_1", name: "W", def: def("manual"), workspaceKey: true }, { shown: { runsOn: { owner: "Ada", workspaceKey: false } } }),
      item("workflows_save", { name: "W", def: def("schedule"), workspaceKey: true }, { shown: { newSchedule: true } }),
    ],
    names: { tool_1: { kind: "tool", name: "Gmail" }, trg_1: { kind: "trigger", name: "Go" } },
  };
  render(<ProposalItems proposal={setup} />);
  const shown = screen
    .getAllByRole("listitem")
    .map((li) => [/one at a time/i, /at most 1 an hour/i, /workspaceKey|takeOver|Runs on/].map((what) => what.test(li.textContent)));
  const [ONE, CAP, KEY] = [true, true, true];
  expect(shown).toEqual([
    [false, false, false],
    [ONE, false, KEY],
    [ONE, CAP, false],
    [ONE, CAP, false],
    [ONE, CAP, false],
    [false, false, false],
    [false, false, false],
    [false, false, false],
    [false, false, false],
    [false, false, KEY],
  ]);
});

test("a schedule's Runs on reads plainly, before and after, and taking it over says it becomes yours", () => {
  const schedule = { kind: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" };
  const update = (input: Record<string, unknown>, runsOn: { owner: string | null; workspaceKey: boolean }) => ({
    tool: "triggers_update",
    used: false,
    refs: ["id"],
    creates: null,
    createdId: null,
    input: { id: "trg_1", ...input },
    shown: { runsOn },
  });
  const setup: ProposalView = {
    id: "prop_7",
    status: "asked",
    items: [
      update({ workspaceKey: false }, { owner: "Ada", workspaceKey: true }),
      update({ takeOver: true }, { owner: "Ada", workspaceKey: false }),
      update({ workspaceKey: true }, { owner: "Ada", workspaceKey: false }),
      {
        tool: "triggers_create",
        used: false,
        refs: ["agentId"],
        creates: "trigger",
        createdId: null,
        input: { agentId: "agent_1", name: "Daily", config: schedule },
      },
    ],
    names: { agent_1: { kind: "agent", name: "Builder" }, trg_1: { kind: "trigger", name: "Morning mail" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [off, takeOver, key, made] = screen.getAllByRole("listitem");
  expect(off!.textContent).toContain("Runs onWorkspace model key → Your subscription");
  expect(takeOver!.textContent).toContain("Runs onAda's subscription → Your subscriptionApproved, it becomes yours");
  expect(key!.textContent).toContain("Runs onAda's subscription → Workspace model key");
  expect(made!.textContent).toContain("Runs onYour subscription");
  for (const item of [off, takeOver, key]) expect(item!.textContent).not.toMatch(/takeOver|workspaceKey/);
});

test("a workflow's new schedule says it runs on your subscription; another trigger taken over says only whose its Jobs become", () => {
  const def = { trigger: { type: "schedule", field: { id: "n1", cron: "0 9 * * *", timezone: "UTC" } }, nodes: [], edges: [] };
  const setup: ProposalView = {
    id: "prop_8",
    status: "asked",
    items: [
      { tool: "workflows_save", used: false, refs: [], creates: "workflow", createdId: null, input: { name: "Digest", def }, shown: { newSchedule: true } },
      { tool: "triggers_update", used: false, refs: ["id"], creates: null, createdId: null, input: { id: "trg_2", takeOver: true }, shown: { owner: "Ada" } },
      // Nothing the card can summarize: the fields read as they are.
      { tool: "triggers_update", used: false, refs: ["id"], creates: null, createdId: null, input: { id: "trg_3", workspaceKey: false } },
    ],
    names: { trg_2: { kind: "trigger", name: "On new rows" }, trg_3: { kind: "trigger", name: "Gone" } },
  };
  render(<ProposalItems proposal={setup} />);
  const [workflow, webhook, raw] = screen.getAllByRole("listitem");
  expect(workflow!.textContent).toContain("Runs onYour subscription");
  expect(webhook!.textContent).toContain("Its JobsAda's → YoursApproved, it becomes yours");
  expect(webhook!.textContent).not.toContain("subscription");
  expect(raw!.textContent).toContain("workspaceKey");
});

test("a proposal names the generated plugin that will record what it creates; one without says nothing of it", () => {
  const { unmount } = render(<ProposalItems proposal={{ ...proposal, plugin: "Generated: Acme Law" }} />);
  expect(screen.getByText("Generated: Acme Law")).toBeTruthy();
  unmount();
  render(<ProposalItems proposal={proposal} />);
  expect(screen.queryByText(/recorded in the plugin/)).toBeNull();
});

test("an agent's self-learning targets read as words, and the workspace's memory with what writing it does", () => {
  const learning: ProposalView = {
    id: "prop_9",
    status: "asked",
    items: [
      {
        tool: "agents_create",
        used: false,
        refs: ["harnessId"],
        input: { name: "Clerk", harnessId: "harness_1", systemPrompt: "", selfLearning: ["agent", "workspace"] },
      },
      {
        tool: "agents_update",
        used: false,
        refs: ["id", "harnessId"],
        input: { id: "agent_1", name: "Builder", harnessId: "harness_1", systemPrompt: "", selfLearning: ["data"] },
      },
      {
        tool: "agents_update",
        used: false,
        refs: ["id", "harnessId"],
        input: { id: "agent_1", name: "Builder", harnessId: "harness_1", systemPrompt: "", selfLearning: [] },
      },
    ],
    names: proposal.names,
  };
  render(<ProposalItems proposal={learning} />);
  const [create, update, off] = screen.getAllByRole("listitem");
  expect(within(create!).getByText("Learns")).toBeTruthy();
  expect(within(create!).getByText("Its own memory")).toBeTruthy();
  expect(within(create!).getByText("The workspace's memory")).toBeTruthy();
  expect(within(create!).getByText("What it writes steers every agent of the workspace.")).toBeTruthy();
  expect(within(update!).getByText("Its tables' memory")).toBeTruthy();
  expect(within(update!).queryByText(/steers every agent/)).toBeNull();
  expect(within(off!).getByText("nothing")).toBeTruthy();
});

const named: ProposalView["names"] = {
  t1: { kind: "table", name: "Clients" },
  t2: { kind: "table", name: "Orders" },
  f1: { kind: "field", name: "Phone" },
  r1: { kind: "row", name: "Ada" },
  a1: { kind: "agent", name: "Builder" },
  tool1: { kind: "tool", name: "Mail" },
  trg1: { kind: "trigger", name: "Daily" },
  h1: { kind: "harness", name: "Claude" },
  p1: { kind: "plugin", name: "Pack" },
  cat1: { kind: "catalog", name: "Gmail" },
  team1: { kind: "team", name: "Support" },
  u1: { kind: "person", name: "Lea" },
  u2: { kind: "person", name: "Sam" },
};
const sentences: [string, Record<string, unknown>, string[], string][] = [
  ["tables_create", { name: "Matters" }, [], "Create a table named Matters."],
  ["tables_rename", { id: "t1", name: "People" }, ["id"], "Rename Clients to People."],
  ["tables_set_primitive", { id: "t1", primitive: true }, ["id"], "Make Clients a primitive table."],
  ["tables_set_primitive", { id: "t1", primitive: false }, ["id"], "Stop Clients being a primitive table."],
  ["tables_delete", { id: "t1" }, ["id"], "Delete the table Clients, its rows and its memory."],
  ["fields_update", { id: "f1", name: "Mobile" }, ["id"], "Change the field Phone."],
  ["fields_reorder", { tableId: "t1", fieldIds: ["f1"] }, ["tableId", "fieldIds"], "Reorder the fields of Clients."],
  ["fields_delete", { id: "f1" }, ["id"], "Delete the field Phone and its values."],
  ["agents_update", { id: "a1", name: "Builder 2" }, ["id"], "Change the agent Builder a1."],
  ["agents_delete", { id: "a1" }, ["id"], "Delete the agent Builder a1 and its triggers."],
  ["agents_create", { name: "Clerk" }, [], "Create an agent named Clerk."],
  [
    "agents_set_tool_permission",
    { agentId: "a1", toolId: "tool1", action: "send", permission: "run" },
    ["agentId", "toolId"],
    "Let Builder a1 run the action send of Mail tool1 without asking.",
  ],
  [
    "agents_set_tool_permission",
    { agentId: "a1", toolId: "tool1", action: "send", permission: "ask" },
    ["agentId", "toolId"],
    "Make Builder a1 ask before it runs the action send of Mail tool1.",
  ],
  [
    "agents_set_tool_permission",
    { agentId: "a1", toolId: "tool1", action: "send", permission: "off" },
    ["agentId", "toolId"],
    "Turn off the action send of Mail tool1 for Builder a1.",
  ],
  ["harnesses_set_limit", { id: "h1", maxWorking: 3 }, ["id"], "Let Claude h1 work on 3 sessions at once."],
  ["harnesses_set_limit", { id: "h1", maxWorking: 1 }, ["id"], "Let Claude h1 work on 1 session at once."],
  [
    "tools_add",
    { name: "Mail", url: "https://mail.example.com/mcp", transport: "http" },
    [],
    "Add the tool Mail, a server Dispand will call at https://mail.example.com/mcp.",
  ],
  ["tools_add_from_catalog", { catalogId: "cat1" }, ["catalogId"], "Add a tool from the catalog entry Gmail cat1."],
  ["tools_delete", { id: "tool1" }, ["id"], "Delete the tool Mail tool1 and its saved headers."],
  [
    "plugins_add_server",
    { pluginId: "p1", server: "api", url: "https://x.example.com/mcp" },
    ["pluginId"],
    "Add the server api of Pack p1 as a tool, called at https://x.example.com/mcp.",
  ],
  ["triggers_create", { agentId: "a1" }, ["agentId"], "Create a trigger that starts Jobs of Builder a1."],
  ["triggers_update", { id: "trg1" }, ["id"], "Change the trigger Daily trg1."],
  ["triggers_hold", { id: "trg1" }, ["id"], "Put the trigger Daily trg1 on hold: what arrives waits."],
  ["triggers_release", { id: "trg1" }, ["id"], "Release the trigger Daily trg1: what waited starts."],
  ["triggers_delete", { id: "trg1" }, ["id"], "Delete the trigger Daily trg1."],
  [
    "marketplaces_add",
    { url: "https://git.example.com/x.git", kind: "git" },
    [],
    "Add the marketplace at https://git.example.com/x.git, where plugins and skills are read from.",
  ],
  [
    "plugins_add_server",
    { pluginId: "p1", server: "api", runnerId: "r1", digest: "d" },
    ["pluginId"],
    "Add the server api of Pack p1 as a tool that runs on a runner.",
  ],
  ["memory_add", { scope: "workspace", path: "rules.md" }, [], "Add the memory entry rules.md in the workspace's memory, which every agent reads."],
  ["memory_add", { scope: "agent", path: "rules.md" }, [], "Add the memory entry rules.md in the proposing agent's own memory."],
  ["memory_add", { scope: "person", path: "rules.md" }, [], "Add the memory entry rules.md in your private memory with this agent."],
  ["memory_add", { scope: "table", tableId: "t1", path: "rules.md" }, ["tableId"], "Add the memory entry rules.md of Clients."],
  ["memory_add", { scope: "table", tableId: { $item: 0 }, path: "rules.md" }, ["tableId"], "Add the memory entry rules.md of the thing item 1 creates."],
  // A table named with another scope is refused when proposed; a recorded one never reads as the table's.
  ["memory_add", { scope: "workspace", tableId: "t1", path: "rules.md" }, ["tableId"], "Add the memory entry rules.md."],
  ["memory_update", { scope: "workspace", path: "rules.md" }, [], "Rewrite the memory entry rules.md in the workspace's memory, which every agent reads."],
  ["memory_update", { scope: "agent", path: "rules.md" }, [], "Rewrite the memory entry rules.md in the proposing agent's own memory."],
  ["memory_update", { scope: "person", path: "rules.md" }, [], "Rewrite the memory entry rules.md in your private memory with this agent."],
  ["memory_update", { scope: "table", tableId: "t1", path: "rules.md" }, ["tableId"], "Rewrite the memory entry rules.md of Clients."],
  // A table named with another scope is refused when proposed; a recorded one never reads as the table's.
  ["memory_update", { scope: "workspace", tableId: "t1", path: "rules.md" }, ["tableId"], "Rewrite the memory entry rules.md."],
  ["memory_remove", { scope: "workspace", path: "rules.md" }, [], "Remove the memory entry rules.md from the workspace's memory, which every agent reads."],
  ["memory_remove", { scope: "agent", path: "rules.md" }, [], "Remove the memory entry rules.md from the proposing agent's own memory."],
  ["memory_remove", { scope: "person", path: "rules.md" }, [], "Remove the memory entry rules.md from your private memory with this agent."],
  ["memory_remove", { scope: "table", tableId: "t1", path: "rules.md" }, ["tableId"], "Remove the memory entry rules.md of Clients."],
  // A table named with another scope is refused when proposed; a recorded one never reads as the table's.
  ["memory_remove", { scope: "workspace", tableId: "t1", path: "rules.md" }, ["tableId"], "Remove the memory entry rules.md."],
  ["rows_create", { tableId: "t1", values: {} }, ["tableId"], "Add a row to Clients."],
  ["rows_update", { id: "r1", values: {} }, ["id"], "Change values of the row Ada."],
  ["rows_delete", { ids: ["r1"] }, ["ids"], "Delete these rows."],
  ["workspace_create_team", { name: "Support", people: ["u1", "u2"] }, ["people"], "Create the workspace team Support with Lea and Sam."],
  ["workspace_create_team", { name: "Support", people: [] }, ["people"], "Create the workspace team Support."],
  ["workspace_update_team", { id: "team1", add: ["u1"] }, ["id", "add", "remove"], "Change the workspace team Support."],
  ["workspace_delete_team", { id: "team1" }, ["id"], "Delete the workspace team Support."],
];

test("every kind of item reads as one whole sentence, its references by name", () => {
  for (const [tool, input, refs, text] of sentences) {
    const { container, unmount } = render(<ProposalItems proposal={{ id: "p", status: "asked", names: named, items: [{ tool, input, refs, used: false }] }} />);
    expect(container.querySelectorAll("li > p")[1]?.textContent, `${tool} ${JSON.stringify(input)}`).toBe(text);
    unmount();
  }
});

test("a workspace team's change names who it adds and removes, and its new name", () => {
  const item = {
    tool: "workspace_update_team",
    input: { id: "team1", name: "Care", add: ["u1"], remove: ["u2"] },
    refs: ["id", "add", "remove"],
    used: false,
  };
  const { container } = render(<ProposalItems proposal={{ id: "p", status: "asked", names: named, items: [item] }} />);
  const fields = [...container.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
  expect(fields).toEqual([
    ["Workspace team", "Support"],
    ["New name", "Care"],
    ["People added", "Lea"],
    ["People removed", "Sam"],
  ]);
});

test("a team deleted since is named as deleted, never by its id", () => {
  const item = { tool: "workspace_delete_team", input: { id: "team_01GONE" }, refs: ["id"], used: true };
  const { container } = render(<ProposalItems proposal={{ id: "p", status: "approved", names: {}, items: [item] }} />);
  expect(container.textContent).toContain("Deleted team");
  expect(container.textContent).not.toContain("team_01GONE");
});

test("a row's values show whole, whatever its fields are called", () => {
  for (const values of [
    { kind: "primitive", Note: "shown" },
    { tableId: "t1", required: true, Note: "shown" },
  ]) {
    const item = { tool: "rows_create", input: { tableId: "t1", values }, refs: ["tableId"], used: false };
    const { container, unmount } = render(<ProposalItems proposal={{ id: "p", status: "asked", names: named, items: [item] }} />);
    expect(container.querySelector("pre")?.textContent).toBe(JSON.stringify(values, null, 2));
    unmount();
  }
});

test("a field's sentences carry its type in words", () => {
  const { container } = render(
    <ProposalItems
      proposal={{
        id: "p",
        status: "asked",
        names: named,
        items: [
          {
            tool: "fields_create",
            input: { tableId: "t1", name: "Owner", type: "rowId", referencesTableId: "t2" },
            refs: ["tableId", "referencesTableId"],
            used: false,
          },
          { tool: "fields_retype", input: { id: "f1", type: "number" }, refs: ["id"], used: false },
        ],
      }}
    />,
  );
  const [create, retype] = [...container.querySelectorAll("li")].map((li) => li.querySelectorAll(":scope > p")[1]?.textContent);
  expect(create).toMatch(/^Add the field Owner, of type .+, to Clients, naming rows of Orders\.$/);
  expect(retype).toMatch(/^Change the type of the field Phone to .+; a value the new type can't hold is cleared, and a Files field's files are deleted\.$/);
});

test("an agent's instruction change marks only its changed lines, other changed fields read was and becomes", () => {
  const before = { name: "Builder", systemPrompt: "Be kind.\nAnswer fast.\nSign off.", harnessId: "h1", description: "" };
  const input = { id: "a1", name: "Builder", systemPrompt: "Be kind.\nAnswer carefully.\nSign off.", harnessId: "h1", description: "Builds" };
  const { container } = render(
    <ProposalItems
      proposal={{ id: "p", status: "asked", names: named, items: [{ tool: "agents_update", input, before, refs: ["id", "harnessId"], used: false }] }}
    />,
  );
  const marked = [...container.querySelectorAll("[data-change]")].map((e) => [e.getAttribute("data-change"), e.textContent?.replace(/^(Added:|Removed:)/, "")]);
  expect(marked).toEqual([
    ["same", "Be kind."],
    ["del", "Answer fast."],
    ["add", "Answer carefully."],
    ["same", "Sign off."],
  ]);
  expect(container.querySelectorAll('[data-change="del"]')).toHaveLength(1);
  expect(container.textContent).toContain("Was: empty");
  expect(container.textContent).toContain("Becomes: Builds");
  // Nothing is hidden by comparing with the live row: an unchanged field still shows.
  expect(container.textContent).toContain("Claude");
});

test("agent-authored instructions render as text, never HTML", () => {
  const input = { id: "a1", systemPrompt: "<img src=x onerror=alert(1)>\nNew" };
  const { container } = render(
    <ProposalItems
      proposal={{
        id: "p",
        status: "asked",
        names: named,
        items: [{ tool: "agents_update", input, before: { systemPrompt: "Old\nNew" }, refs: ["id"], used: false }],
      }}
    />,
  );
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
});

test("an instruction changed only by a hidden character still reads as changed, through the summary card too", () => {
  const proposal: ProposalView = {
    id: "p",
    status: "asked",
    names: named,
    items: [
      { tool: "agents_update", input: { id: "a1", systemPrompt: "A⟨U+200B⟩\nKeep" }, before: { systemPrompt: "A\u200B\nKeep" }, refs: ["id"], used: false },
    ],
  };
  // Handed on already shown, as the summary card does.
  for (const given of [proposal, shownProposal(proposal)]) {
    const { container, unmount } = render(<ProposalItems proposal={given} />);
    expect([...container.querySelectorAll(".line-through")].map((l) => l.textContent)).toEqual(["Removed:A⟨U+200B⟩"]);
    unmount();
  }
});

test("a self-learning change keeps the words and the workspace warning", () => {
  const { container } = render(
    <ProposalItems
      proposal={{
        id: "p",
        status: "asked",
        names: named,
        items: [{ tool: "agents_update", input: { id: "a1", selfLearning: ["workspace"] }, before: { selfLearning: [] }, refs: ["id"], used: false }],
      }}
    />,
  );
  expect(container.textContent).toContain("The workspace's memory");
  expect(container.textContent).toContain("What it writes steers every agent of the workspace.");
});

test("a drafted agent's card names the settings its draft can't hold", () => {
  const input = { plugin: "Mail desk", name: "Mailer", harness: "cli", systemPrompt: "Answer mail." };
  const draft = (shown?: unknown) => (
    <ProposalItems proposal={{ id: "p", status: "asked", names: {}, items: [{ tool: "agents_draft", input, shown, refs: [], used: false }] }} />
  );
  const { container, rerender } = render(draft({ notKept: ["model", "skillPackageIds"] }));
  expect(container.textContent).toContain("The draft doesn't keep: Model and Skills. Add them once the agent is made.");
  rerender(draft());
  expect(container.textContent).not.toContain("The draft doesn't keep");
});

test("an in-flight item does not claim completion", () => {
  render(<ProposalItems proposal={{ ...proposal, items: [{ ...proposal.items[0]!, used: true, pending: true }] }} />);
  expect(screen.queryByText("done")).toBeNull();
});

test("answered proposals do not compare requested values with live settings", () => {
  render(
    <ProposalItems
      proposal={{
        id: "p",
        status: "approved",
        names: {},
        items: [{ tool: "agents_update", input: { name: "Approved name" }, before: { name: "Later name" }, refs: [], used: false }],
      }}
    />,
  );
  expect(screen.getByText("Approved name")).toBeTruthy();
  expect(screen.queryByText("Later name")).toBeNull();
});

test("checkpoint › the proposal shows the before and after, still once approved", () => {
  for (const status of ["asked", "approved"] as const) {
    const view: ProposalView = {
      id: "prop_5",
      status,
      items: [{ tool: "workspace_set_checkpoint", used: false, refs: [], input: { checkpoint: 500, before: 100 }, before: { checkpoint: 100 } }],
      names: {},
    };
    render(<ProposalItems proposal={view} />);
    const item = screen.getByRole("listitem");
    expect(item.textContent).toMatch(/Was:\s*100/);
    expect(item.textContent).toMatch(/Becomes:\s*500/);
    // The before is read once, as the checkpoint's: never as a row of its own.
    expect(within(item).queryByText("before")).toBeNull();
    cleanup();
  }
});

test("ProposalItems › before and after lines", () => {
  const item = (tool: string, input: unknown, shown?: unknown): ProposalView["items"][number] => ({
    tool,
    used: false,
    refs: [],
    input,
    ...(shown ? { shown } : {}),
  });
  render(
    <ProposalItems
      proposal={{
        id: "prop_spend",
        status: "asked",
        names: {},
        items: [
          item(
            "spending_set_budget",
            { change: { scope: "agent", agentId: "agent_mail", budget: { period: "day", cents: 2000 } }, before: { period: "day", cents: 1000 } },
            { name: "Mail triage" },
          ),
          item("spending_set_budget", { change: { scope: "workspace", cents: 25_000 }, before: null }),
          item(
            "spending_set_budget",
            { change: { scope: "trigger", triggerId: "trg_new", budget: null }, before: { period: "day", cents: 4000 } },
            { name: "New invoice", agent: "Mail triage" },
          ),
          item("spending_set_job_limit", { change: { scope: "workspace", cents: 200 }, before: 500 }, { pauses: { jobs: 2 } }),
          item("spending_set_time_zone", { change: { timeZone: "Europe/Paris" }, before: "UTC" }),
          item(
            "triggers_delete",
            { id: "trg_new" },
            { forms: 3, built: 2, budget: { period: "day", cents: 4000, reached: true, resetsAt: "2026-12-05T00:00:00Z", jobs: 2, items: 5 } },
          ),
          item(
            "spending_set_job_limit",
            { change: { scope: "trigger", triggerId: "trg_new", cents: null }, before: 2000 },
            { name: "New invoice", agent: "Mail triage", inherits: 500, pauses: { jobs: 1 } },
          ),
          item(
            "spending_set_price",
            { change: { harnessId: "h_local", model: "llama-4", price: { free: true } }, before: null },
            { name: "Local", at: "openai-compatible, https://llm.test/v1", endpoint: "binding" },
          ),
          ...[80, null].map((percent) =>
            item(
              "spending_set_runner_plan_limit",
              { change: { runnerId: "runner_1", harness: "codex", window: "10080:gpt", percent }, before: percent ? null : 80 },
              { name: "Workstation" },
            ),
          ),
        ],
      }}
    />,
  );
  const rows = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(rows[0]).toContain("Raise Mail triage's daily budget from $10 to $20.");
  expect(rows[1]).toContain("Set this workspace's budget to $250 a month (now none).");
  // A trigger is named with its agent and its id: two agents' triggers may share a name.
  expect(rows[2]).toContain("Remove the budget of the trigger New invoice of the agent Mail triage (now $40 a day). trg_new");
  expect(rows[3]).toContain("Lower this workspace's limit per Job from $5 to $2.");
  expect(rows[3]).toContain("2 running Jobs you can see have already spent more: they can pause at their next model call.");
  expect(rows[4]).toContain("Count the budgets' days and months in Europe/Paris (now UTC).");
  expect(rows[5]).toMatch(/Its \$40 a day budget is reached: its 2 paused Jobs stay paused until .+\./);
  expect(rows[5]).toContain("5 items waiting for it go with it.");
  expect(rows[5]).toContain("3 forms on pages start it, and are deleted with it.");
  expect(rows[5]).toContain("2 pages built by agents start it: their buttons stop working.");
  // A removed override says the limit its Jobs go from and to, and what that pauses.
  expect(rows[6]).toContain(
    "Remove the limit per Job of the trigger New invoice of the agent Mail triage: its Jobs' limit goes from $20 to $5, the one they inherit. trg_new",
  );
  expect(rows[6]).toContain("1 running Job you can see has already spent more: it can pause at its next model call.");
  // A price names the endpoint it is approved for, never its binding.
  expect(rows[7]).toContain(
    "Set the price of llama-4 on Local (openai-compatible, https://llm.test/v1) to nothing: this endpoint doesn't charge (now the list price).",
  );
  expect(rows[7]).not.toContain("binding");
  expect(rows[8]).toContain("On Workstation's ChatGPT login, stop work nobody waits for at 80% of the Weekly · gpt window (now none). Chats go on.");
  expect(rows[9]).toContain("Remove the limit on the Weekly · gpt window of Workstation's ChatGPT login (now 80%).");
  // The change's raw input is never shown as a row of its own.
  expect(rows[0]).not.toContain("agent_mail");
});

test("a limit on one's own subscription reads as one line, its window named as Your usage names it, in English and French", () => {
  const item = (harness: string, window: string, percent: number | null): ProposalView["items"][number] => ({
    tool: "spending_set_plan_limit",
    used: false,
    refs: [],
    input: { harness, window, percent },
  });
  const view: ProposalView = {
    id: "prop_limit",
    status: "asked",
    names: {},
    items: [
      item("claude-code", "300", 80),
      item("codex", "10080", 50),
      item("claude-code", "10080:Opus", null),
      // A model's name may hold a colon.
      item("claude-code", "10080:Claude 5: Opus", 99),
    ],
  };
  const lines = () => screen.getAllByRole("listitem").map((li) => li.textContent);
  render(<ProposalItems proposal={view} />);
  // The line says the whole item: its raw input is never shown as rows of its own.
  expect(lines()).toEqual([
    "1.Change the limit on your own subscriptionStop using your Claude subscription at 80% of its 5-hour window.",
    "2.Change the limit on your own subscriptionStop using your ChatGPT subscription at 50% of its Weekly window.",
    "3.Change the limit on your own subscriptionRemove the limit on your Claude subscription's Weekly · Opus window.",
    "4.Change the limit on your own subscriptionStop using your Claude subscription at 99% of its Weekly · Claude 5: Opus window.",
  ]);
  cleanup();
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <ProposalItems proposal={view} />
    </I18nextProvider>,
  );
  expect(lines()[0]).toMatch(/Ne plus utiliser votre abonnement Claude dès 80\s%\sde sa fenêtre «\s5 heures\s»\.$/);
  expect(lines()[2]).toMatch(/Retirer la limite de la fenêtre «\sSemaine · Opus\s» de votre abonnement Claude\.$/);
});

test("a row reads by the names of its table, its fields and what its values point at, never by their ids", () => {
  const { container } = render(
    <ProposalItems
      proposal={{
        id: "prop_rows",
        status: "asked",
        names: {
          tbl_1: { kind: "table", name: "Clients" },
          row_1: { kind: "row", name: "Ada", detail: say("data.field.ofTable", { table: "Clients" }), tableId: "tbl_1" },
          row_2: { kind: "row", name: "", detail: say("data.field.ofTable", { table: "Clients" }), tableId: "tbl_1" },
        },
        items: [
          {
            tool: "rows_create",
            used: false,
            refs: ["tableId"],
            input: { tableId: "tbl_1", values: { fld_1: "Grace", fld_2: "c_1", fld_3: "row_9", fld_4: "x", fld_5: true, fld_6: null } },
            cells: [
              { field: "Name", value: "Grace" },
              { field: "Status", value: "c_1", text: "Open" },
              { field: "Firm", value: "row_9", text: null },
              { field: "Other firm", value: "row_8", text: "Acme", tableId: "tbl_2" },
              { field: null, value: "x" },
              { field: "Active", value: true },
              { field: "Phone", value: null },
            ],
          },
          {
            tool: "rows_update",
            used: false,
            refs: ["id"],
            input: { id: "row_1", values: { fld_1: 12345.6789 } },
            cells: [{ field: "Age", value: 12345.6789 }],
          },
          { tool: "rows_delete", used: false, refs: ["ids"], input: { ids: ["row_1", "row_2", "row_3"] } },
        ],
      }}
    />,
  );
  const [created, updated, deleted] = screen.getAllByRole("listitem").map((li) => li.textContent);
  for (const part of ["Add a row to Clients", "NameGrace", "StatusOpen", "FirmNot available", "Deleted fieldx", "Activeyes", "PhoneEmpty"])
    expect(created!.toLowerCase()).toContain(part.toLowerCase());
  expect(updated).toContain("Change values of the row Ada (of the table Clients).");
  expect(updated).toContain("Age12345.6789");
  for (const part of ["Ada (of the table Clients)", "Untitled row (of the table Clients)", "Deleted row"]) expect(deleted).toContain(part);
  expect(container.textContent).not.toMatch(/(fld|tbl|row|c)_\d/);
  // Two rows may be called the same: each opens in its table.
  expect(screen.getByRole("link", { name: "Untitled row" }).getAttribute("href")).toBe("/settings/data/tbl_1?row=row_2");
  expect(screen.getByRole("link", { name: "Acme" }).getAttribute("href")).toBe("/settings/data/tbl_2?row=row_8");
});

test("a write whose values retention removed says so, and still names where it wrote", () => {
  const swept = (tool: string, input: unknown) => ({ tool, input, refs: ["tableId"], used: true, contentRemoved: true });
  render(
    <ProposalItems
      proposal={{
        id: "prop_old",
        status: "approved",
        names: { table_1: { kind: "table", name: "Clients" } },
        items: [swept("rows_create", { tableId: "table_1" }), swept("memory_add", { scope: "workspace" })],
      }}
    />,
  );
  const [row, memory] = screen.getAllByRole("listitem");
  expect(row!.textContent).toMatch(/Add a row to a table.*Retention removed this change’s content\..*Clients/);
  expect(memory!.textContent).toMatch(/Retention removed this change’s content\..*workspace/);
  expect(memory!.textContent).not.toContain("{{path}}");
});

test("an item reads each field as the items before it leave it, and the others as they are now", () => {
  const field = (id: string, to: string) => ({ tool: "fields_update", used: false, refs: ["id"], creates: null, createdId: null, input: { id, name: to } });
  const proposal: ProposalView = {
    id: "prop_swap",
    status: "asked",
    items: [
      field("fld_home", "Spare"),
      field("fld_work", "Home"),
      {
        tool: "fields_reorder",
        used: false,
        refs: ["tableId", "fieldIds"],
        creates: null,
        createdId: null,
        input: { tableId: "tbl_c", fieldIds: ["fld_work", "fld_home"] },
        fieldNames: { fld_work: "Home", fld_home: "Spare" },
      },
    ],
    names: {
      tbl_c: { kind: "table", name: "Clients" },
      fld_home: { kind: "field", name: "Home" },
      fld_work: { kind: "field", name: "Work" },
    },
  };
  render(<ProposalItems proposal={proposal} />);
  const [first, , order] = screen.getAllByRole("listitem").map((li) => li.textContent);
  // Its own field as it is now; the order's as the renames before it leave them, each with its name now beside it.
  expect(first).toContain("Home");
  expect(first).not.toContain("now");
  expect(order).toMatch(/Home \(now “Work”\).*Spare \(now “Home”\)/);
});

test.each([
  ["en" as const, "triggers_update", { enabled: false }, "Turn off and drop 3 waiting? They start no Job and can't be brought back."],
  ["en" as const, "triggers_delete", {}, "3 waiting on its hold are dropped if you delete it or turn it off: they start no Job and can't be brought back."],
  [
    "en" as const,
    "triggers_update",
    { config: { kind: "webhook" } },
    "Saving drops the 3 items that wait: they were found under the former settings, and start no Job.",
  ],
  [
    "fr" as const,
    "triggers_update",
    { enabled: false },
    "Désactiver et abandonner 3 en attente ? Aucun Job ne démarre pour eux, et ils ne peuvent pas être récupérés.",
  ],
])(
  "proposals › a change of a trigger on hold says how many waiting items it drops, as the person's own dialog does (%s, %s)",
  async (lang, tool, input, words) => {
    const { I18nextProvider } = await import("react-i18next");
    const { createI18n } = await import("../../lib/i18n.ts");
    const view = (drops?: number): ProposalView => ({
      id: "prop_drops",
      status: "asked",
      names: { trg_1: { kind: "trigger", name: "Calls" } },
      items: [{ tool, input: { id: "trg_1", ...input }, refs: ["id"], used: false, ...(drops ? { drops } : {}) }],
    });
    const card = (drops?: number) => (
      <I18nextProvider i18n={createI18n(lang)}>
        <ProposalItems proposal={view(drops)} />
      </I18nextProvider>
    );
    const { container, rerender } = render(card(3));
    expect(container.textContent).toContain(words);
    rerender(card(4));
    expect(container.textContent).toContain(words.replace("3", "4"));
    rerender(card());
    expect(container.textContent).not.toContain(words.slice(0, 12));
  },
);

test("proposals › an item refused because its trigger changed since says so", () => {
  const item = { tool: "triggers_delete", input: { id: "trg_1" }, refs: ["id"], used: true, failed: true, reason: say("triggers.moved") };
  render(<ProposalItems proposal={{ id: "prop_moved", status: "approved", names: { trg_1: { kind: "trigger", name: "Calls" } }, items: [item] }} />);
  expect(screen.getByText("refused")).toBeTruthy();
  expect(screen.getByText("This trigger changed since this change was proposed: read it again, then propose the change again.")).toBeTruthy();
});

test("an item that writes to a table only managers open says that alone", () => {
  render(
    <ProposalItems
      proposal={{
        id: "prop_closed",
        status: "asked",
        names: {},
        items: [{ tool: "rows_create", input: { tableId: "managers-only" }, refs: [], used: false, managersOnly: true }],
      }}
    />,
  );
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("This item writes to a table only managers can open.")).toBeTruthy();
  expect(item.textContent).not.toContain("managers-only");
  expect(within(item).queryByRole("term")).toBeNull();
  expect(within(item).queryByRole("alert")).toBeNull();
});

test("a table only managers can open reads as such, not as its placeholder id", () => {
  render(
    <ProposalItems
      proposal={{
        id: "prop_h",
        status: "asked",
        names: {},
        items: [{ tool: "agents_update", used: false, refs: ["tableId"], input: { id: "agent_1", tableId: HIDDEN_TABLE } }],
      }}
    />,
  );
  expect(screen.getAllByText("A table only managers can open").length).toBeGreaterThan(0);
  expect(screen.queryByText(HIDDEN_TABLE, { exact: false })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
