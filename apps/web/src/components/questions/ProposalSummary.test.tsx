// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ProposalItems, type ProposalView } from "./ProposalItems.tsx";
import { ProposalSummary } from "./ProposalSummary.tsx";
import { permissionsAt } from "../../test/permissions.ts";

/** The reader's, which a schedule's words leave out. */
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const workspace = vi.hoisted(() => ({ role: "owner" }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));

// What a plugin installs is shown by its own component, which reads the workspace's harnesses.
vi.mock("./PluginInstallItem.tsx", () => ({ PluginInstallItem: () => null }));

afterEach(() => {
  cleanup();
  workspace.role = "owner";
});

const routing: ProposalView = {
  id: "prop_route",
  status: "asked",
  outcome: "Route urgent requests to On-call",
  difference: "Today, every request goes to Support. With this change, urgent ones reach On-call.",
  groups: [
    { name: "Urgent requests reach On-call", items: [0, 1] },
    { name: "Support keeps the rest", items: [2] },
  ],
  consequences: [
    { item: 0, kind: "access" },
    { item: 1, kind: "running" },
    { item: 2, kind: "loss" },
  ],
  items: [
    {
      tool: "agents_create",
      input: { name: "On-call", dataTables: ["table_1"] },
      refs: ["dataTables"],
      used: false,
      tools: [{ toolId: "tool_mail", runs: ["send_email"] }],
    },
    {
      tool: "triggers_create",
      input: { agentId: { $item: 0 }, name: "Monday", config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
      refs: ["agentId"],
      used: false,
    },
    { tool: "triggers_delete", input: { id: "trigger_1" }, refs: ["id"], used: false },
  ],
  names: {
    table_1: { kind: "table", name: "Requests" },
    tool_mail: { kind: "tool", name: "Mail" },
    trigger_1: { kind: "trigger", name: "Everything to Support" },
  },
};

test("a proposal leads with its outcome, and states what approving does before any group is opened", () => {
  render(<ProposalSummary proposal={routing} />);
  expect(screen.getByText("Route urgent requests to On-call")).toBeTruthy();
  expect(screen.getByText(/urgent ones reach On-call/)).toBeTruthy();
  // Read from the items: who gains access, what starts and when, what is lost.
  expect(screen.getByText("Who gains access")).toBeTruthy();
  expect(screen.getByText("Runs without asking: send_email", { exact: false })).toBeTruthy();
  expect(screen.getByText("Requests")).toBeTruthy();
  // A schedule is said once, in its own section, after the groups and before what approving does.
  const schedule = screen.getByRole("button", { name: /Every Monday at 09:00/ });
  expect(schedule.textContent).toContain("Monday · the new “On-call”");
  expect(screen.queryByText("What starts running, and when")).toBeNull();
  const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(before(document.querySelector("[data-groups]")!, schedule)).toBe(true);
  expect(before(schedule, document.querySelector("[data-consequences]")!)).toBe(true);
  fireEvent.click(schedule);
  expect(within(screen.getByRole("list", { name: "Monday" })).getByText("2.")).toBeTruthy();
  // What is lost stays in view; who gains access is folded.
  expect(screen.getByText("What will be lost").closest("details")).toBeNull();
  expect(screen.getByText("Who gains access").closest("details")!.open).toBe(false);
  expect(screen.getByText(/Delete the trigger/)).toBeTruthy();
  expect(screen.queryByText("Who receives information")).toBeNull();
  // The items themselves wait in their groups, numbered as in the proposal.
  expect(screen.queryByRole("list", { name: "Support keeps the rest" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Support keeps the rest/ }));
  const group = screen.getByRole("list", { name: "Support keeps the rest" });
  expect(within(group).getAllByRole("listitem")).toHaveLength(1);
  expect(within(group).getByText("3.")).toBeTruthy();
  expect(screen.getByText(/Approving lets the agent make every change listed/)).toBeTruthy();
});

test("without groups, the changes wait in one; a group naming something not yours opens", () => {
  render(<ProposalSummary proposal={{ ...routing, groups: null }} />);
  expect(screen.getByRole("button", { name: /^Review 2 changes/ })).toBeTruthy();
  cleanup();
  render(<ProposalSummary proposal={{ ...routing, names: { ...routing.names, trigger_1: undefined! } }} />);
  expect(screen.getByRole("list", { name: "Support keeps the rest" })).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Support keeps the rest" })).getAllByRole("alert")[0]!.textContent).toContain("trigger_1");
});

test("a single change shows its before and after directly", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_digest",
        status: "asked",
        outcome: "Move the Monday digest one hour later",
        difference: "The new time takes effect with your next Monday digest.",
        groups: null,
        consequences: [{ item: 0, kind: "running" }],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "schedule", cron: "0 10 * * 1", timezone: zone } },
            before: { config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Monday digest" } },
      }}
    />,
  );
  const item = screen.getByRole("listitem");
  expect(within(item).getByText("Was:").parentElement!.textContent).toContain("Every Monday at 09:00");
  expect(within(item).getByText("Becomes:").parentElement!.textContent).toContain("Every Monday at 10:00");
  expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
  // What approving does, without the change said twice.
  expect(screen.getByText("What starts running, and when")).toBeTruthy();
  expect(screen.getAllByText(/Change the trigger/)).toHaveLength(1);
});

test("a trigger change that lists a field agents may filter on shows the fields and what listing one allows", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_fields",
        status: "asked",
        outcome: "Let agents wait for one pull request",
        difference: "Agents can wait for the next delivery about a given pull request.",
        groups: null,
        consequences: [{ item: 0, kind: "information" }],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "webhook", filterFields: ["pull_request.number"] } },
            before: { config: { kind: "webhook" } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Pull requests" } },
      }}
    />,
  );
  expect(screen.getByText("The fields of its items agents may filter their waits on change:")).toBeTruthy();
  expect(screen.getByText("Added:").parentElement?.textContent).toBe("Added: pull_request.number");
  expect(screen.getByText("An agent can learn a listed field's value by trying values.")).toBeTruthy();
  // Nothing taken off: no wait ends.
  expect(screen.queryByText("Taken off:")).toBeNull();
  expect(screen.queryByText(/taken off the list stop waiting/)).toBeNull();
});

test("a trigger change that adds one field and takes another off names both, and says the waits on the one taken off end", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_fields_swap",
        status: "asked",
        outcome: "Filter on the title, not the action",
        difference: "Agents wait by a pull request's title instead of its action.",
        groups: null,
        consequences: [{ item: 0, kind: "information" }],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "webhook", filterFields: ["pull_request.number", "pull_request.title"] } },
            before: { config: { kind: "webhook", filterFields: ["pull_request.number", "action"] } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Pull requests" } },
      }}
    />,
  );
  expect(screen.getByText("Added:").parentElement?.textContent).toBe("Added: pull_request.title");
  expect(screen.getByText("Taken off:").parentElement?.textContent).toBe("Taken off: action");
  expect(screen.getByText("An agent can learn a listed field's value by trying values.")).toBeTruthy();
  expect(screen.getByText(/taken off the list stop waiting at their next check/)).toBeTruthy();
});

test("a trigger change that clears the fields agents may filter on says so, and that the waits on them end", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_fields_off",
        status: "asked",
        outcome: "Stop filtering on pull requests",
        difference: "Agents can no longer wait for a given pull request.",
        groups: null,
        consequences: [{ item: 0, kind: "information" }],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "webhook" } },
            before: { config: { kind: "webhook", filterFields: ["pull_request.number"] } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Pull requests" } },
      }}
    />,
  );
  expect(screen.getByText("Agents may no longer filter their waits on any field of its items.")).toBeTruthy();
  expect(screen.getByText("Taken off:").parentElement?.textContent).toBe("Taken off: pull_request.number");
  expect(screen.getByText(/taken off the list stop waiting at their next check/)).toBeTruthy();
});

test("a poll shows what each call sends, and a trigger turned on when it starts again", () => {
  const poll = { kind: "poll", toolId: "tool_mail", action: "search_emails", arguments: { query: "from:bank" }, idPath: "id", interval: 600 };
  render(
    <ProposalSummary
      proposal={{
        ...routing,
        groups: null,
        consequences: [
          { item: 0, kind: "running" },
          { item: 1, kind: "running" },
        ],
        items: [
          { tool: "triggers_create", input: { agentId: "agent_1", name: "Bank", config: poll }, refs: ["agentId"], used: false },
          {
            tool: "triggers_update",
            input: { id: "trigger_1", enabled: true },
            before: { enabled: false, config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { ...routing.names, agent_1: { kind: "agent", name: "Clerk" } },
      }}
    />,
  );
  expect(screen.getByText("Each poll calls search_emails with:")).toBeTruthy();
  expect(screen.getByText(/"query": "from:bank"/)).toBeTruthy();
  expect(screen.getByText(/every 10 minutes/)).toBeTruthy();
  expect(screen.getByText("Every Monday at 09:00")).toBeTruthy();
});

test("each kind says what matters for it: recipients, what is lost for good, costs, what a trigger waits for", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_all",
        status: "asked",
        plugin: "Generated: Acme",
        outcome: "Set Acme up",
        difference: "Acme's work then runs on its own.",
        groups: null,
        consequences: [
          { item: 0, kind: "access" },
          { item: 0, kind: "information" },
          { item: 1, kind: "information" },
          { item: 2, kind: "loss" },
          { item: 3, kind: "costs" },
          { item: 4, kind: "running" },
          { item: 5, kind: "running" },
          { item: 6, kind: "unclassified" },
        ],
        items: [
          {
            tool: "agents_update",
            input: {
              id: "agent_1",
              bundles: ["data", "configure"],
              selfLearning: ["agent"],
              dataTables: "all",
              consultMode: "whitelist",
              consults: [{ agentId: "agent_2" }],
              escalateMode: "whitelist",
              escalations: [{ userId: "user_1" }],
            },
            refs: ["id", "dataTables"],
            used: false,
          },
          { tool: "memory_add", input: { scope: "workspace", path: "acme.md" }, refs: [], used: false },
          { tool: "tables_delete", input: { id: "table_1" }, refs: ["id"], used: false },
          { tool: "workspace_set_checkpoint", input: { checkpoint: 50, before: 20 }, refs: [], used: false },
          {
            tool: "triggers_create",
            input: { agentId: "agent_1", name: "New row", enabled: true, config: { kind: "primitive", tableId: "table_1", operations: ["created"] } },
            refs: ["agentId"],
            used: false,
          },
          { tool: "triggers_update", input: { id: "trigger_1", enabled: true }, refs: ["id"], used: false },
          { tool: "something_new", input: {}, refs: [], used: false },
        ],
        names: {
          agent_1: { kind: "agent", name: "Clerk" },
          agent_2: { kind: "agent", name: "Bookkeeper" },
          table_1: { kind: "table", name: "Orders" },
          trigger_1: { kind: "trigger", name: "Nightly" },
          user_1: { kind: "person", name: "Eve" },
        },
      }}
    />,
  );
  expect(screen.getByText(/recorded in the plugin/)).toBeTruthy();
  // The rights, apart from the overview above them.
  const rights = within(document.querySelector("[data-consequences] details dl") as HTMLElement);
  expect(rights.getByText("every table")).toBeTruthy();
  expect(rights.getByText("work on data")).toBeTruthy();
  expect(rights.getByText("change tables and fields and make proposals")).toBeTruthy();
  expect(screen.getByText("Its own memory")).toBeTruthy();
  expect(screen.getByText("Only the agents picked")).toBeTruthy();
  expect(screen.getByText("Bookkeeper", { exact: false })).toBeTruthy();
  expect(screen.getByText("Only the people picked")).toBeTruthy();
  // A person by name, with their account id: two members may share a name.
  expect(screen.getByText("Eve")).toBeTruthy();
  expect(screen.getByText("user_1")).toBeTruthy();
  expect(screen.getByText("What it writes steers every agent of the workspace.")).toBeTruthy();
  expect(screen.getByText("This can't be undone.")).toBeTruthy();
  expect(screen.getByText(/after 50 Jobs.*\(now 20\)/)).toBeTruthy();
  expect(screen.getByText("When a row is created")).toBeTruthy();
  expect(screen.getByText("It turns on.")).toBeTruthy();
  expect(screen.getByText("Other change")).toBeTruthy();
  expect(screen.getByText("something_new")).toBeTruthy();
});

test("an id inside a trigger's config that names nothing of the person's opens its group", () => {
  render(
    <ProposalSummary
      proposal={{
        ...routing,
        groups: null,
        consequences: [],
        items: [
          { tool: "tables_create", input: { name: "Orders" }, refs: [], used: false },
          {
            tool: "triggers_create",
            input: { agentId: "agent_1", name: "New", config: { kind: "primitive", tableId: "table_gone", operations: ["created"] } },
            refs: ["agentId"],
            used: false,
          },
        ],
        names: { agent_1: { kind: "agent", name: "Clerk" } },
      }}
    />,
  );
  expect(screen.getByRole("list", { name: "What is proposed" })).toBeTruthy();
});

test("an agent given a community skill says on the closed card that it follows third-party instructions and asks before each change", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_skill",
        status: "asked",
        outcome: "Review pull requests",
        difference: "A skill from the directory reviews them.",
        groups: null,
        consequences: [
          { item: 0, kind: "access" },
          { item: 0, kind: "instructions" },
        ],
        items: [{ tool: "agents_create", input: { name: "Reviewer", skillPackageIds: ["skillpkg_1"] }, refs: ["skillPackageIds"], used: false }],
        names: { skillpkg_1: { kind: "skill", name: "review-code" } },
      }}
    />,
  );
  expect(screen.getByText("Who follows third-party instructions")).toBeTruthy();
  expect(screen.getByText("Gives this agent third-party instructions: every change it makes asks you first.")).toBeTruthy();
});

test.each([
  { tool: "workspace_set_checkpoint", input: { checkpoint: 50, before: 20 } },
  { tool: "workspace_create_team", input: { name: "Support", people: [] } },
  { tool: "workspace_update_team", input: { id: "team1", name: "Care" } },
  { tool: "workspace_delete_team", input: { id: "team1" } },
])("says $tool needs a manager's yes, only to someone who isn't one", (item) => {
  const change = {
    ...routing,
    groups: [],
    consequences: [],
    items: [{ ...item, refs: [], used: false }],
  } satisfies ProposalView;
  const note = () => screen.queryByText(/Only someone who manages this workspace/);
  render(<ProposalSummary proposal={change} />);
  expect(note()).toBeNull();
  cleanup();
  workspace.role = "member";
  render(<ProposalSummary proposal={change} />);
  expect(note()).toBeTruthy();
  cleanup();
  render(<ProposalSummary proposal={{ ...change, status: "approved" }} />);
  expect(note()).toBeNull();
  cleanup();
  render(<ProposalSummary proposal={routing} />);
  expect(note()).toBeNull();
});

test("what will be lost names a field as the item does: under the name the items before it give it, its name now set apart", () => {
  const field = { refs: ["id"], used: false, creates: null, createdId: null };
  render(
    <ProposalSummary
      proposal={{
        id: "prop_swap",
        status: "asked",
        items: [
          { ...field, tool: "fields_update", input: { id: "fld_home", name: "Spare" } },
          { ...field, tool: "fields_update", input: { id: "fld_work", name: "Home" } },
          { ...field, tool: "fields_delete", input: { id: "fld_work" }, fieldNames: { fld_work: "Home" } },
        ],
        names: { fld_home: { kind: "field", name: "Home" }, fld_work: { kind: "field", name: "Work" } },
        consequences: [{ item: 2, kind: "loss" }],
      }}
    />,
  );
  const lost = screen.getByText("What will be lost").parentElement!;
  expect(lost.textContent).toMatch(/Home \(now “Work”\)/);
  // The note is the card's own, apart from the name: a field named like it reads otherwise.
  expect(within(lost).getByText("(now “Work”)").tagName).toBe("SPAN");
  // The overview names the field as the item does, not as it is called now.
  expect(document.querySelector("[data-overview]")!.textContent).toBe("1 change can delete or replace something: Home.");
});

const factory: ProposalView = {
  id: "prop_factory",
  status: "asked",
  outcome: "Set up the factory",
  difference: "Four agents work on the same tables.",
  groups: null,
  consequences: [
    { item: 2, kind: "access" },
    { item: 3, kind: "access" },
    { item: 4, kind: "access" },
    { item: 5, kind: "access" },
    { item: 6, kind: "access" },
    { item: 7, kind: "running" },
    { item: 8, kind: "running" },
    { item: 9, kind: "running" },
  ],
  items: [
    { tool: "tables_create", input: { name: "Ventures" }, refs: [], used: false, creates: "table" },
    { tool: "tables_create", input: { name: "Work" }, refs: [], used: false, creates: "table" },
    ...["Lead", "SEO", "Engineer"].map((name) => ({
      tool: "agents_create",
      input: { name, bundles: ["data"], dataTables: [{ $item: 0 }, { $item: 1 }], selfLearning: ["agent"] },
      refs: ["dataTables"],
      used: false,
      creates: "agent",
    })),
    {
      tool: "agents_update",
      input: { id: "agent_1", bundles: ["data"], dataTables: "all" },
      refs: ["id"],
      used: false,
      tools: [{ toolId: "tool_mail", runs: ["send_email"] }],
    },
    {
      tool: "agents_set_tool_permission",
      input: { agentId: "agent_1", toolId: "tool_mail", action: "read_email", permission: "run" },
      refs: ["agentId", "toolId"],
      used: false,
    },
    {
      tool: "triggers_create",
      input: { agentId: "agent_1", name: "Monday", config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
      refs: ["agentId"],
      used: false,
    },
    // Things the items before it make are named, never numbered.
    {
      tool: "triggers_create",
      input: { agentId: { $item: 2 }, name: "New row", config: { kind: "primitive", tableId: { $item: 0 }, operations: ["created"] } },
      refs: ["agentId"],
      used: false,
    },
    {
      tool: "triggers_create",
      input: { agentId: { $item: 3 }, name: "Weekly", config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
      refs: ["agentId"],
      used: false,
    },
  ],
  names: { agent_1: { kind: "agent", name: "Clerk" }, tool_mail: { kind: "tool", name: "Mail" } },
} as never;

test("the overview says in plain words who can do what, with no item numbers", () => {
  render(<ProposalSummary proposal={factory} />);
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual([
    "3 new agents can work on data in Ventures and Work.",
    "1 existing agent can now work on data in every table.",
    "3 changes can start something running: Monday, New row, and Weekly.",
  ]);
  // The overview and the detail never say "(item n)": the items are named, the numbers stay in the groups.
  const block = document.querySelector("[data-consequences]")!.textContent;
  expect(block).not.toMatch(/item \d/);
  expect(block).toContain("A change to the new table “Ventures”");
  expect(document.querySelector("[data-schedules]")!.textContent).toContain("Weekly · the new agent “SEO”");
});

test("the rights are grouped by what they give, each line naming every agent given it", () => {
  render(<ProposalSummary proposal={factory} />);
  const rights = within(document.querySelector("[data-consequences] details dl") as HTMLElement);
  // One line for the permission, not one block per agent.
  const data = rights.getByText("work on data", { selector: "span.font-medium" }).parentElement!;
  expect(data.textContent).toContain("Lead (new), SEO (new), Engineer (new), and Clerk");
  // One line for each table, listing the agents.
  const ventures = rights.getByText("Ventures", { selector: "li bdi" }).closest("li")!;
  expect(ventures.textContent).toContain("Lead (new), SEO (new), and Engineer (new)");
  expect(rights.getAllByText("Ventures", { selector: "li bdi" })).toHaveLength(1);
  expect(rights.getByText("every table").closest("li")!.textContent).toContain("Clerk");
  expect(rights.getByText("Its own memory").closest("li")!.textContent).toContain("Lead (new), SEO (new), and Engineer (new)");
  // A tool's actions: the item's list and a single permission change are merged by action.
  expect(rights.getByText(/Runs without asking: send_email/).closest("li")!.textContent).toContain("Clerk");
  expect(rights.getByText(/Runs without asking: read_email/).closest("li")!.textContent).toContain("Clerk");
});

test("an agent given no permission at all says so on its own line", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [{ item: 0, kind: "access" }],
        items: [{ tool: "agents_update", input: { id: "agent_1", bundles: [], dataTables: [] }, refs: ["id"], used: false }],
      }}
    />,
  );
  const rights = within(document.querySelector("[data-consequences]") as HTMLElement);
  expect(rights.getAllByText("none").map((line) => line.closest("li")!.textContent)).toEqual(["noneClerk agent_1", "noneClerk agent_1"]);
});

test("an agent named by several items counts once, and one left with nothing is not said to gain", () => {
  const same = { tool: "agents_update", input: { id: "agent_1", bundles: ["data"], dataTables: "all" }, refs: ["id"], used: false };
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [0, 1, 2, 3].map((item) => ({ item, kind: "access" as const })),
        items: [
          same,
          same,
          { tool: "agents_update", input: { id: "agent_2", bundles: [], dataTables: [] }, refs: ["id"], used: false },
          { tool: "agents_create", input: { name: "Bare", bundles: [], dataTables: [] }, refs: [], used: false },
        ],
        names: { ...factory.names, agent_2: { kind: "agent", name: "Bookkeeper" } },
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 existing agent can now work on data in every table."]);
});

test("an agent whose instructions or harness change without new rights has its own line in the overview", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [{ item: 1, kind: "access" }],
        items: [
          { tool: "tables_create", input: { name: "Requests" }, refs: [], used: false, creates: "table" },
          { tool: "agents_update", input: { id: "agent_2", systemPrompt: "Answer briefly.", harnessId: "harness_2" }, refs: ["id"], used: false },
        ],
        names: { ...factory.names, agent_2: { kind: "agent", name: "Bookkeeper" } },
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 existing agent's instructions or settings change: Bookkeeper."]);
});

test("an agent changed while its rights are emptied has its own line, not one of new access", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [{ item: 1, kind: "access" }],
        items: [
          { tool: "tables_create", input: { name: "Requests" }, refs: [], used: false, creates: "table" },
          {
            tool: "agents_update",
            input: { id: "agent_2", systemPrompt: "Answer briefly.", bundles: [], dataTables: [] },
            refs: ["id"],
            used: false,
          },
        ],
        names: { ...factory.names, agent_2: { kind: "agent", name: "Bookkeeper" } },
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 existing agent's instructions or settings change: Bookkeeper."]);
});

test("names in the overview are set apart from the card's words", () => {
  render(<ProposalSummary proposal={factory} />);
  const [line] = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect([...line!.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["Ventures", "Work"]);
});

test("a new agent and a permission given to it by reference are one agent in the overview", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [
          { item: 0, kind: "access" },
          { item: 1, kind: "access" },
        ],
        items: [
          { tool: "agents_create", input: { name: "Scout", bundles: [], dataTables: "all" }, refs: [], used: false, creates: "agent" },
          {
            tool: "agents_set_tool_permission",
            input: { agentId: { $item: 0 }, toolId: "tool_mail", action: "read_email", permission: "run" },
            refs: ["agentId", "toolId"],
            used: false,
          },
        ],
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 other agent also gets access, listed below."]);
});

test("an agent made and then narrowed by a later item shows both rights: the first item stays made if the second fails", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [
          { item: 2, kind: "access" },
          { item: 3, kind: "access" },
        ],
        items: [
          ...factory.items.slice(0, 2),
          { tool: "agents_create", input: { name: "Scout", bundles: ["data"] }, refs: [], used: false, creates: "agent" },
          { tool: "agents_update", input: { id: { $item: 2 }, dataTables: [{ $item: 0 }] }, refs: ["id", "dataTables"], used: false },
        ],
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 new agent can work on data in every table."]);
  const rights = within(document.querySelector("[data-consequences] details dl") as HTMLElement);
  expect(rights.getByText("every table").closest("li")!.textContent).toContain("Scout (new)");
  // The later item names the agent by what it makes.
  expect(rights.getByText(/Ventures/).closest("li")!.textContent).toContain("the new agent “Scout”");
});

test("tables of the same name are told apart by their detail, in the rights and in the overview", () => {
  const detail = (text: string) => ({ text });
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [0, 1].map((item) => ({ item, kind: "access" as const })),
        items: ["table_a", "table_b"].map((table) => ({
          tool: "agents_create",
          input: { name: table, bundles: ["data"], dataTables: [table] },
          refs: ["dataTables"],
          used: false,
        })),
        names: { table_a: { kind: "table", name: "Orders", detail: detail("A") }, table_b: { kind: "table", name: "Orders", detail: detail("B") } },
      }}
    />,
  );
  // Two agents, two tables: never one line for "Orders", nor two overview sentences that read alike.
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 new agent can work on data in Orders (A).", "1 new agent can work on data in Orders (B)."]);
  const rights = document.querySelector("[data-consequences] details dl")!;
  expect(rights.textContent).toContain("Orders (A)");
  expect(rights.textContent).toContain("Orders (B)");
});

test("two new agents with one name keep their item numbers where one is given rights and one is scheduled", () => {
  const twin = (tables: unknown) => ({
    tool: "agents_create",
    input: { name: "Clerk", bundles: ["data"], dataTables: tables },
    refs: [],
    used: false,
    creates: "agent",
  });
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [
          { item: 0, kind: "access" },
          { item: 1, kind: "access" },
          { item: 2, kind: "running" },
        ],
        items: [
          twin("all"),
          twin([]),
          {
            tool: "triggers_create",
            input: { agentId: { $item: 1 }, name: "Nightly", config: { kind: "schedule", cron: "0 9 * * 1", timezone: zone } },
            refs: ["agentId"],
            used: false,
          },
        ],
      }}
    />,
  );
  const block = document.querySelector("[data-consequences]")!.textContent;
  expect(block).toContain("Clerk (new, item 1)");
  expect(block).toContain("Clerk (new, item 2)");
  expect(document.querySelector("[data-schedules]")!.textContent).toContain("the new agent “Clerk” (item 2)");
});

test("a plugin's setup is counted in the overview as access, though no agent's rights say it", () => {
  render(
    <ProposalSummary
      proposal={{
        ...factory,
        consequences: [
          { item: 0, kind: "access" },
          { item: 2, kind: "access" },
        ],
        items: [
          { tool: "plugins_install", input: { entryName: "Mail" }, refs: [], used: false },
          factory.items[0]!,
          { tool: "agents_create", input: { name: "Scout", bundles: ["data"], dataTables: "all" }, refs: [], used: false },
        ],
      }}
    />,
  );
  const overview = within(document.querySelector("[data-overview]") as HTMLElement).getAllByRole("listitem");
  expect(overview.map((line) => line.textContent)).toEqual(["1 new agent can work on data in every table.", "1 change can give agents access."]);
});

test("a workflow's card says when it runs, the agents it starts, what each Tool step calls and sends, and the rows it overwrites", () => {
  const def = {
    trigger: { type: "schedule", field: { id: "n_when", key: "monday", type: "schedule", label: "Monday", cron: "0 9 * * 1", timezone: zone } },
    steps: [
      { id: "n_find", key: "open", type: "data", name: "Open requests", action: "find-rows", tableId: "table_1", filters: [], limit: 20 },
      { id: "n_ask", key: "sum", type: "agent", name: "Summary", agentId: "agent_1", prompt: "Sum up." },
      {
        id: "n_send",
        key: "send",
        type: "tool",
        name: "Send",
        toolId: "tool_mail",
        action: "notify",
        inputs: [
          { param: "channel", source: { type: "value", value: "#ops" } },
          { param: "rows", source: { type: "output", nodeId: "n_find", name: "rows" } },
        ],
      },
      { id: "n_mark", key: "mark", type: "data", name: "Mark", action: "update-row", tableId: "table_1", rowId: { type: "value", value: "row_1" }, inputs: [] },
    ],
    edges: [],
  };
  render(
    <ProposalSummary
      proposal={{
        id: "prop_wf",
        status: "asked",
        outcome: "A weekly digest",
        difference: "Today nothing is sent; then the open requests go to #ops every Monday.",
        groups: null,
        consequences: ["running", "access", "information", "loss"].map((kind) => ({ item: 0, kind: kind as "running" })),
        items: [{ tool: "workflows_save", input: { name: "Digest", def }, refs: ["id"], used: false }],
        names: { table_1: { kind: "table", name: "Requests" }, tool_mail: { kind: "tool", name: "Mail" }, agent_1: { kind: "agent", name: "Writer" } },
      }}
    />,
  );
  const card = screen.getByText("On approval").closest("[data-consequences]") as HTMLElement;
  expect(within(card).getByText(/Every Monday at 09:00/)).toBeTruthy();
  expect(card.textContent).toContain("Summary starts Writer agent_1 on every run.");
  expect(card.textContent).toContain("Send calls notify of Mail tool_mail with its sign-in, without asking, on every run.");
  expect(card.textContent).toContain("Send sends to notify of Mail tool_mail:");
  expect(card.textContent).toContain("#ops");
  expect(card.textContent).toContain("what Open requests gives as rows");
  expect(card.textContent).toContain("Mark overwrites values of rows of Requests on every run, rows nobody sees here.");
});

test("among several changes, turning off a trigger on hold says in the open what it drops", () => {
  const items: ProposalView["items"] = [
    { tool: "triggers_update", input: { id: "trg_1", enabled: false }, refs: ["id"], used: false, drops: 3 },
    { tool: "triggers_update", input: { id: "trg_2", name: "Mail" }, refs: ["id"], used: false },
  ];
  const names = { trg_1: { kind: "trigger", name: "Calls" }, trg_2: { kind: "trigger", name: "Post" } };
  render(<ProposalSummary proposal={{ id: "prop_off", status: "asked", outcome: "Quiet", items, names, consequences: [{ item: 0, kind: "loss" }] }} />);
  expect(document.querySelector("[data-consequences]")!.textContent).toContain("Turn off and drop 3 waiting? They start no Job and can't be brought back.");
});

test("a manager's step says whose setup it is, and without a setup's name, only whose", () => {
  const step: ProposalView = { id: "prop_step", status: "asked", from: "Lea", setup: "Mail desk", items: [], names: {} };
  render(<ProposalSummary proposal={step} />);
  expect(
    screen.getByText(
      /^Lea asks you to approve what their “Mail desk” setup needs from a manager\. Approving lets Dispand make exactly these changes, once each/,
    ),
  ).toBeTruthy();
  cleanup();
  render(<ProposalSummary proposal={{ ...step, setup: null }} />);
  expect(screen.getByText(/^Lea asks you to approve what their setup needs from a manager\./)).toBeTruthy();
  cleanup();
  render(<ProposalSummary proposal={{ ...step, from: null }} />);
  expect(screen.getByText(/^The agent asks you to approve these changes/)).toBeTruthy();
});

test("a fix Stem drafted from a plugin's notes says so, says the version is installed, marks each change by its source, and says Dispand makes it", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_fix",
        status: "asked",
        outcome: "Keep replies in plain words",
        difference: "Drafting now writes plainly; the step still asks for formal letters.",
        groups: null,
        consequences: [
          { item: 0, kind: "instructions" },
          { item: 0, kind: "running" },
        ],
        items: [
          {
            tool: "workflows_save",
            input: {
              id: "wf_1",
              name: "Replies",
              def: {
                trigger: { type: "manual", field: { id: "n0", key: "start", type: "button", label: "Start" } },
                steps: [
                  { id: "draft", key: "draft", type: "agent", name: "Draft the reply", agentId: "agent_d", prompt: "Ask Drafting for a reply in plain words." },
                ],
                edges: [{ from: "n0", to: "draft" }],
              },
            },
            refs: ["id"],
            used: false,
          },
        ],
        names: { wf_1: { kind: "workflow", name: "Replies" }, agent_d: { kind: "agent", name: "Drafting" } },
        notes: {
          plugin: "law-firm",
          version: "1.1.0",
          installedAt: "2026-12-20T10:00:00Z",
          edits: [
            {
              id: "wf_1",
              kind: "workflow",
              field: "step:draft",
              mark: "notes",
              step: "Draft the reply",
              before: "Ask Drafting for a formal reply.",
              after: "Ask Drafting for a reply in plain words.",
            },
          ],
          changed: [],
        },
      }}
    />,
  );
  expect(screen.getByText("Written by Stem after reading the plugin author's notes for law-firm 1.1.0.")).toBeTruthy();
  expect(screen.getByText(/law-firm was updated to 1\.1\.0 on .*\. Until you approve, Replies may not work as before\./)).toBeTruthy();
  expect(screen.getByText("Only in its notes")).toBeTruthy();
  // The change in words: the step by its name, its text before and after; the full definition folded.
  expect(screen.getByText("The step “Draft the reply”")).toBeTruthy();
  expect(screen.getByText("Ask Drafting for a formal reply.")).toBeTruthy();
  expect(screen.getByText("Ask Drafting for a reply in plain words.")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Full definition/ }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(/changed since Stem wrote/)).toBeNull();
  // Dispand makes the change, not the agent; "On approval" names the agent it starts, never by its id.
  expect(screen.getByText("Approving lets Dispand make exactly this change, once.")).toBeTruthy();
  const effects = document.querySelector("[data-consequences]")!;
  expect(effects.textContent).toContain("Draft the reply starts Drafting on every run.");
  expect(effects.textContent).not.toContain("agent_d");
});

test("a fix whose item changed since it was drafted names each changed field, says that item is refused, and opens the full definition", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_fix",
        status: "asked",
        outcome: "Keep replies in plain words",
        difference: "Plainly.",
        groups: null,
        consequences: [{ item: 0, kind: "instructions" }],
        items: [
          {
            tool: "workflows_save",
            input: {
              id: "wf_1",
              name: "Replies",
              def: { trigger: { type: "manual", field: { id: "n0", key: "start", type: "button", label: "Start" } }, steps: [], edges: [] },
            },
            refs: ["id"],
            used: false,
          },
        ],
        names: { wf_1: { kind: "workflow", name: "Replies" } },
        notes: {
          plugin: "law-firm",
          version: "1.1.0",
          installedAt: null,
          edits: [{ id: "wf_1", kind: "workflow", field: "step:draft", mark: "files", step: "Draft", before: "Formal.", after: "Plain." }],
          changed: [
            { id: "wf_1", field: "name" },
            { id: "wf_1", field: "step:check", step: "Check" },
          ],
        },
      }}
    />,
  );
  expect(
    screen.getByText(
      "Replies changed since Stem wrote this fix (name and The step “Check”): its change won’t be made when you approve, and Replies stays as it is.",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: /Full definition/ }).getAttribute("aria-expanded")).toBe("true");
});

test("the notes of a drafted setup show as text above its items, and nothing does without any", () => {
  const { unmount } = render(<ProposalSummary proposal={{ ...routing, setupNotes: ["send_message was Off for Billing: set it again", "<b>Bold</b>"] }} />);
  const notes = screen.getByRole("region", { name: "Notes from the setup" });
  expect(
    within(notes)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["send_message was Off for Billing: set it again", "<b>Bold</b>"]);
  expect(notes.compareDocumentPosition(document.querySelector("[data-groups]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  unmount();
  render(<ProposalSummary proposal={{ ...routing, setupNotes: null }} />);
  expect(screen.queryByText("Notes from the setup")).toBeNull();
});

test("a webhook trigger's card says which events start its Jobs, and that removing the list means every event", () => {
  const card = (tool: string, input: object, before?: object) => {
    const item = { tool, input, before, refs: [], used: false };
    render(<ProposalSummary proposal={{ ...routing, groups: null, consequences: [{ item: 0, kind: "running" }], items: [item] } as never} />);
    // None at all once nothing is left to say (`startsSays`).
    const text = document.querySelector("[data-consequences]")?.textContent ?? "";
    const listed = [...document.querySelectorAll("[data-consequences] li")].map((li) => li.textContent);
    cleanup();
    return { text, listed };
  };
  const only = "Starts a Job for these events only:";
  const every = "Starts a Job for every event.";
  const list = { kind: "webhook", events: ["issues", "pull_request"] };
  const none = { kind: "webhook" };
  const made = card("triggers_create", { agentId: "a", name: "GitHub", config: list });
  expect(made.text).toContain(only);
  expect(made.listed).toEqual(["issues", "pull_request"]);
  expect(card("triggers_create", { agentId: "a", name: "GitHub", config: none }).text).toContain(every);
  const removed = card("triggers_update", { id: "trigger_1", config: none }, { enabled: true, config: list });
  expect(removed.text).toContain(every);
  expect(removed.text).toContain("Before: only issues, pull_request.");
  const changed = card("triggers_update", { id: "trigger_1", config: { kind: "webhook", events: ["push"] } }, { enabled: true, config: list });
  expect(changed.listed).toEqual(["push"]);
  expect(changed.text).not.toContain("Before");
  // The same events in another order, or the trigger only turned on: nothing to say of them.
  const same = { kind: "webhook", events: ["pull_request", "issues"] };
  for (const [input, before] of [
    [{ config: same }, { enabled: true, config: list }],
    [{ enabled: true }, { enabled: false, config: list }],
  ] as const) {
    const { text } = card("triggers_update", { id: "trigger_1", ...input }, before);
    expect(text).not.toContain(only);
    expect(text).not.toContain(every);
  }
});

test("a table only managers open is neither drawn nor named on the card: each item on it says only that", () => {
  const closed = (tool: string) => ({ tool, input: { tableId: "managers-only" }, refs: [], used: false, managersOnly: true as const });
  const { container } = render(
    <ProposalSummary
      proposal={{
        id: "prop_closed",
        status: "asked",
        names: {},
        items: [closed("tables_create"), closed("rows_delete")],
        consequences: [{ item: 1, kind: "loss" }],
      }}
    />,
  );
  // The consequence says it at once; the items, once their group is open.
  expect(screen.getAllByText("This item writes to a table only managers can open.")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /Review/ }));
  expect(screen.getAllByText("This item writes to a table only managers can open.")).toHaveLength(3);
  expect(container.textContent).not.toContain("managers-only");
});

/** An item that opens a private poll, as the server gives it to its owner: `drops`, what goes. */
const opening = (drops?: { waiting: number; polls: boolean }) => ({
  tool: "triggers_update",
  input: { id: "trigger_1", access: "workspace" },
  before: { access: "private", enabled: true, config: { kind: "poll", toolId: "tool_1", action: "list" } },
  refs: ["id"],
  used: false,
  ...(drops ? { privateDrops: drops } : {}),
});
const LINES = [
  "Everything it collected while private is deleted, including what arrives until this change is applied.",
  "2 waiting items will be dropped.",
  "Its poll history will be cleared.",
  "The Audit keeps how many items it received and their size, never their content.",
];

test("a proposal that opens a private trigger table changes wait on says how many will start Jobs, alone or before any group of several is opened", () => {
  const item = (changes: number) => ({
    ...opening({ waiting: 0, polls: false }),
    before: { access: "private", enabled: true, config: { kind: "primitive", tableId: "table_1", operations: ["created"] } },
    privateDrops: { waiting: 0, polls: false, changes },
  });
  const other = { tool: "triggers_update", input: { id: "trigger_1", name: "Rows" }, refs: ["id"], used: false };
  const names = { trigger_1: { kind: "trigger", name: "Morning" }, table_1: { kind: "table", name: "Clients" } };
  const consequences = [{ item: 0, kind: "information" as const }];
  for (const [items, line] of [
    [[item(1)], "1 waiting table change will start a Job of the workspace."],
    [[item(3), other], "3 waiting table changes will start Jobs of the workspace."],
  ] as const) {
    render(<ProposalSummary proposal={{ id: "prop_open", status: "asked", items: [...items], names, consequences }} />);
    expect(screen.getAllByText(line)).toHaveLength(1);
    expect(screen.getByText(line).closest("details")).toBeNull();
    expect(screen.queryByText(/will be (dropped|cleared)|Everything it collected|The Audit keeps/)).toBeNull();
    cleanup();
  }
});

test("a proposal that opens a private trigger says what goes as its form does, alone or before any group of several is opened", () => {
  const drops = { waiting: 2, polls: true };
  const other = { tool: "triggers_update", input: { id: "trigger_1", name: "Mail" }, refs: ["id"], used: false };
  const names = { trigger_1: { kind: "trigger", name: "Morning" } };
  const consequences = [
    { item: 0, kind: "information" as const },
    { item: 0, kind: "loss" as const },
  ];
  const one: ProposalView = { id: "prop_open", status: "asked", items: [opening(drops)], names, consequences };
  const { unmount } = render(<ProposalSummary proposal={one} />);
  for (const line of LINES) expect(screen.getAllByText(line)).toHaveLength(1);
  unmount();
  const several = render(<ProposalSummary proposal={{ ...one, items: [opening(drops), other] }} />);
  for (const line of LINES) expect(screen.getByText(line).closest("details")).toBeNull();
  // The counts are under the sentence, together.
  expect(screen.getByText(LINES[0]!).parentElement!.textContent).toBe(LINES.join(""));
  several.unmount();
  // Nothing goes yet: the sentence and what the Audit keeps, still.
  render(<ProposalSummary proposal={{ ...one, items: [opening(), other], consequences: consequences.slice(0, 1) }} />);
  for (const line of [LINES[0]!, LINES[3]!]) expect(screen.getByText(line).closest("details")).toBeNull();
  expect(screen.queryByText(/will be/)).toBeNull();
  cleanup();
  // Decided: nothing is to come.
  render(<ProposalItems proposal={{ ...one, status: "declined", items: [opening()] }} />);
  for (const line of LINES) expect(screen.queryByText(line)).toBeNull();
});

test.each([
  ["workspace", "Everyone in the workspace will read what its Jobs bring back from your Mail account.", [{ item: 0, kind: "information" as const }]],
  // Private as it uses one, whether it says so or not: nobody else receives anything, and its accounts are named all the same.
  [undefined, "Only you see this trigger and its Jobs, which may use your Mail account.", []],
])("the private accounts a trigger is opened with are named in view, alone or among several changes: access %s", (access, line, consequences) => {
  const input = { agentId: "agent_1", name: "Morning", ...(access ? { access } : {}), config: { kind: "webhook" } };
  const opens = { tool: "triggers_create", input, refs: ["agentId"], used: false, accounts: [{ tool: "tool_mail", signIn: "signin_mail", name: "Mail" }] };
  const other = { tool: "triggers_update", input: { id: "trigger_1", name: "Mail" }, refs: ["id"], used: false };
  const names = { agent_1: { kind: "agent", name: "Clerk" }, trigger_1: { kind: "trigger", name: "Noon" } };
  for (const items of [[opens], [opens, other]]) {
    render(<ProposalSummary proposal={{ id: "prop_open", status: "asked", items, names, consequences }} />);
    expect(screen.getAllByText(line)).toHaveLength(1);
    expect(screen.getByText(line).closest("details")).toBeNull();
    cleanup();
  }
});

test("a config-only change of an enabled webhook, its events as they were, shows no empty heading for what starts running", () => {
  render(
    <ProposalSummary
      proposal={{
        id: "prop_hook_config",
        status: "asked",
        outcome: "Let agents wait for one pull request",
        difference: "Agents can wait for the next delivery about a given pull request.",
        groups: null,
        consequences: [
          { item: 0, kind: "information" },
          { item: 0, kind: "running" },
        ],
        items: [
          {
            tool: "triggers_update",
            input: { id: "trigger_1", config: { kind: "webhook", events: ["push"], filterFields: ["pull_request.number"] } },
            before: { enabled: true, config: { kind: "webhook", events: ["push"] } },
            refs: ["id"],
            used: false,
          },
        ],
        names: { trigger_1: { kind: "trigger", name: "Pull requests" } },
      }}
    />,
  );
  expect(screen.getByText("Added:")).toBeTruthy();
  expect(screen.queryByText("What starts running, and when")).toBeNull();
});
