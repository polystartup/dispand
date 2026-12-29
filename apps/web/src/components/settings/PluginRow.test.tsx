// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { say } from "@dispand/domain/messages/index.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const noChange: import("../../test/fake-api.ts").Outputs["plugins"]["updatePreview"] = {
  sha: "b".repeat(40),
  conflicts: [],
  changes: [],
  additions: [],
  later: [],
  templates: [],
  reaches: [],
  removals: [],
  tables: [],
  releaseNotes: { from: null, to: "b".repeat(40), version: null, text: null },
  runsNatively: { before: [], after: [], changed: false, code: false },
  names: {},
  reviewed: "r".repeat(64),
};
const workspace = vi.hoisted(() => ({ role: "owner" }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { PluginRow } = await import("./PluginRow.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const none = { skills: [], mcpServers: [], agents: [] };
const base = {
  description: "",
  updatedAt: new Date(),
  packageId: null,
  skills: [],
  tools: [],
  agents: [],
  tables: [],
  fields: [],
  triggers: [],
  definitions: { agents: [], primitives: [], triggers: [] },
  available: none,
  notImported: [],
  nativeBehind: false,
  community: false,
  autoUpdate: { by: null, scanned: false },
  availableSha: null,
  found: null,
  history: null,
};

function mount(plugin: Parameters<typeof PluginRow>[0]["plugin"]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ul>
        <PluginRow plugin={plugin} />
      </ul>
    </QueryClientProvider>,
  );
}

test("a generated plugin lists what was created, by kind, has nothing to update, and says removing it keeps them", async () => {
  fake.plugins.uninstall.mockResolvedValue(undefined);
  fake.plugins.uninstallPreview.mockResolvedValue({ elements: [], reviewed: "r".repeat(64) });
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  mount({
    ...base,
    id: "plugin_1",
    name: "Generated: Acme Law",
    source: "generated",
    marketplace: null,
    url: null,
    sha: null,
    tables: [{ id: "t1", name: "Matters" }],
    fields: [{ id: "f1", name: "Matters.Status" }],
    agents: [{ id: "a1", name: "Clerk" }],
    triggers: [{ id: "tr1", name: "Clerk: Ask" }],
    tools: [{ id: "tool1", name: "Search" }],
  });
  const row = screen.getByRole("listitem", { name: "Generated: Acme Law" });
  for (const text of ["Matters", "Matters.Status", "Clerk", "Clerk: Ask", "Search"]) expect(row.textContent).toContain(text);
  expect(row.textContent).toMatch(/removing it keeps them/);
  expect(row.textContent).not.toMatch(/Skills:/);
  expect(screen.queryByRole("button", { name: "Update Generated: Acme Law" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Remove Generated: Acme Law" }));
  expect(fake.plugins.uninstall).not.toHaveBeenCalled();
  const dialog = await screen.findByRole("dialog");
  // It only lists what was created: nothing in the workspace is its own.
  expect(dialog.textContent).toContain("removing it removes nothing else");
  await userEvent.click(screen.getByRole("button", { name: "Remove plugin" }));
  expect(fake.plugins.uninstall.mock.calls[0]![0]).toEqual({ id: "plugin_1", reviewed: "r".repeat(64), choices: {} });
});

test("a marketplace plugin reads as before: where it came from, its commit, Update", () => {
  mount({
    ...base,
    id: "plugin_2",
    name: "superpowers",
    source: "marketplace",
    marketplace: "acme",
    url: "https://example.com/p.git",
    sha: "0123456789abcdef",
    skills: [{ name: "tdd", description: "" }],
  });
  const row = screen.getByRole("listitem", { name: "superpowers" });
  expect(row.textContent).toContain("From acme · 0123456");
  expect(row.textContent).toContain("Choose what to remove; items you keep stay in your workspace");
  expect(row.textContent).toContain("tdd");
  expect(screen.getByRole("button", { name: "Update superpowers" })).toBeTruthy();
});

test("a plugin's definitions are listed by kind, each marked once something was set up from it", () => {
  fake.plugins.tableChanges.mockResolvedValue([]);
  mount({
    ...base,
    id: "plugin_3",
    name: "law-firm",
    source: "marketplace",
    marketplace: "firms",
    url: "https://example.com/law-firm.git",
    sha: "0123456789abcdef",
    tables: [{ id: "tbl_1", name: "Clients" }],
    definitions: {
      primitives: [
        { name: "Clients", setUp: true },
        { name: "Matters", setUp: false },
      ],
      agents: [{ name: "Drafting", description: "", harness: null, selfLearning: [], setUp: false }],
      triggers: [{ name: "Research recorded", agent: "Drafting", setUp: false }],
    },
  });
  const row = screen.getByRole("listitem", { name: "law-firm" });
  expect(row.textContent).toContain("Tables: Clients");
  expect(row.textContent).toContain("Table definitions: Clients (set up), Matters");
  expect(row.textContent).toContain("Agent definitions: Drafting");
  expect(row.textContent).toContain("Trigger definitions: Research recorded");
});

const installed = { ...base, id: "plugin_1", name: "law-firm", source: "marketplace", marketplace: "firms", sha: "a".repeat(40) } as unknown as Parameters<
  typeof PluginRow
>[0]["plugin"];

test("an update that changes only what runs natively stops on its screen, with the change against the pinned revision", async () => {
  const hook = (text: string) => ({ key: "hook:hooks/hooks.json:Stop:0:0", kind: "hook" as const, label: "Stop", text });
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [hook("echo one")], after: [hook("echo two")], changed: true, code: true },
    sha: "b".repeat(40),
    conflicts: [],
    changes: [],
    additions: [],
    removals: [],
    tables: [],
    releaseNotes: { from: null, to: "b".repeat(40), version: null, text: null },
    names: {},
    reviewed: "r".repeat(64),
  });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  const section = await screen.findByRole("region", { name: "Runs natively" });
  expect(section.querySelector('[data-change="del"]')!.textContent).toContain("echo one");
  expect(section.querySelector('[data-change="add"]')!.textContent).toContain("echo two");
  expect(fake.plugins.update).not.toHaveBeenCalled();
});

test("an update with nothing to look at applies at once", async () => {
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [], after: [], changed: false, code: false },
    sha: "b".repeat(40),
    conflicts: [],
    additions: [],
    removals: [],
    changes: [{ key: "agent:a:dataTables", kind: "agent", id: "a", name: "Drafting", field: "dataTables", class: "silent", before: ["t"], after: [] }],
    names: {},
    reviewed: "r".repeat(64),
  });
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  expect((await screen.findByText("Updated to bbbbbbb.")).textContent).toBeTruthy();
  expect(fake.plugins.update.mock.calls[0]![0]).toEqual({ id: "plugin_1", reviewed: "r".repeat(64) });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("an update with nothing to look at still opens its sheet when Stem found fixes for that version", async () => {
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [], after: [], changed: false, code: false },
    sha: "b".repeat(40),
    conflicts: [],
    additions: [],
    removals: [],
    changes: [],
    names: {},
    reviewed: "r".repeat(64),
  });
  const uses = [{ kind: "workflow", name: "Replies", owner: "Ana" }];
  const plugin = { ...installed, found: { sha: "b".repeat(40), version: "1.1.0", reason: null, uses, status: "drafted", people: ["Ana"] } } as typeof installed;
  fake.plugins.list.mockResolvedValue([plugin]);
  mount(plugin);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  expect(await screen.findByRole("heading", { name: "What Stem found" })).toBeTruthy();
  expect(fake.plugins.update).not.toHaveBeenCalled();
});

test("an update that rewords an agent or meets the owner's own change stops on its screen, and applies what they confirm", async () => {
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [], after: [], changed: false, code: false },
    sha: "b".repeat(40),
    conflicts: [
      { key: "agent:a:systemPrompt", kind: "agent", id: "a", name: "Drafting", field: "systemPrompt", old: "Draft.", mine: "Mine.", next: "Draft well." },
    ],
    changes: [
      { key: "agent:b:systemPrompt", kind: "agent", id: "b", name: "Intake", field: "systemPrompt", class: "wording", before: "Read.", after: "Read all." },
    ],
    additions: [],
    removals: [],
    tables: [],
    releaseNotes: { from: null, to: "b".repeat(40), version: null, text: null },
    names: {},
    reviewed: "r".repeat(64),
  });
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40), failed: [{ name: "Intake", reason: { text: "Harness not found" } }] });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  const dialog = await screen.findByRole("dialog");
  expect(fake.plugins.update).not.toHaveBeenCalled();
  expect(dialog.textContent).toContain("1 wording change");
  await userEvent.click(screen.getByRole("radio", { name: "Take the plugin's" }));
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(fake.plugins.update.mock.calls[0]![0]).toEqual({
    id: "plugin_1",
    reviewed: "r".repeat(64),
    take: ["agent:a:systemPrompt"],
    choices: {},
    tables: {},
    stem: [],
  });
  // What an element's own checks refused is said, not hidden.
  expect((await screen.findByText(/except Intake \(Harness not found\)/)).textContent).toContain("Updated to bbbbbbb");
});

test("after an update that adds elements, Set up opens: they are made from there, not by the update", async () => {
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [], after: [], changed: false, code: false },
    sha: "b".repeat(40),
    conflicts: [],
    changes: [],
    additions: [{ key: "agent:Billing", kind: "agent", name: "Billing", detail: { text: "Prepares invoices." } }],
    removals: [],
    tables: [],
    releaseNotes: { from: null, to: "b".repeat(40), version: null, text: null },
    names: {},
    reviewed: "r".repeat(64),
  });
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  fake.harnesses.list.mockResolvedValue([]);
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  expect((await screen.findByRole("dialog")).textContent).toContain("New in this version");
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(fake.plugins.update.mock.calls[0]![0]).toEqual({ id: "plugin_1", reviewed: "r".repeat(64), take: [], choices: {}, tables: {}, stem: [] });
  expect((await screen.findByRole("dialog")).textContent).toContain("Set up law-firm");
});

test("what a new version drops is on the update's screen with the removal's choices, and they are what is sent", async () => {
  fake.plugins.updatePreview.mockResolvedValue({
    ...noChange,
    runsNatively: { before: [], after: [], changed: false, code: false },
    sha: "b".repeat(40),
    conflicts: [],
    changes: [],
    additions: [],
    removals: [
      { key: "table:t1", kind: "table", id: "t1", name: "Research", reasons: [say("plugins.reason.rows", { count: 1 })], needs: [], keepOnly: null },
      { key: "agent:a1", kind: "agent", id: "a1", name: "Matter upkeep", reasons: [], needs: [], keepOnly: null },
    ],
    tables: [],
    releaseNotes: { from: null, to: "b".repeat(40), version: null, text: null },
    names: {},
    reviewed: "r".repeat(64),
  });
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("No longer in this version");
  expect(screen.getByRole("group", { name: "Research" }).textContent).toContain("It has 1 row");
  expect(dialog.textContent).toContain("1 other element goes with the plugin.");
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(fake.plugins.update.mock.calls[0]![0]).toEqual({
    id: "plugin_1",
    reviewed: "r".repeat(64),
    take: [],
    choices: { "table:t1": "keep" },
    tables: {},
    stem: [],
  });
});

test("a table change an update didn't apply shows on the row with Apply, which applies it with its token", async () => {
  const reviewed = "r".repeat(64);
  fake.plugins.tableChanges.mockResolvedValue([
    {
      tableId: "tbl_1",
      name: "Matters",
      changes: [
        { key: "remove:Conclusions", kind: "remove", field: "Conclusions", ticked: false, loses: 3, reviewed },
        { key: "retype:Clients", kind: "retype", field: "Clients", ticked: false, stale: say("plugins.table.unsupported"), reviewed },
      ],
    },
  ]);
  fake.plugins.applyTableChange.mockResolvedValue({});
  mount({ ...installed, tables: [{ id: "tbl_1", name: "Matters" }] });
  const apply = await screen.findByRole("button", { name: "Apply to Matters: Remove the field Conclusions" });
  const row = screen.getByRole("listitem", { name: "law-firm" });
  expect(row.textContent).toContain("Not applied to Matters from the plugin");
  expect(row.textContent).toContain("Applied, it removes the values of 3 rows.");
  // One that can't apply says why, with nothing to press.
  expect(row.textContent).toContain("It can't be applied here: change the field by hand.");
  expect(screen.queryByRole("button", { name: "Apply to Matters: Change the type of Clients" })).toBeNull();
  await userEvent.click(apply);
  expect(fake.plugins.applyTableChange.mock.calls[0]![0]).toEqual({ id: "plugin_1", tableId: "tbl_1", key: "remove:Conclusions", reviewed });
  expect((await screen.findByRole("status")).textContent).toBe("Applied to Matters.");
});

test("a plugin whose code moved past its native revision says so; a manager approves the new one, a member can't", async () => {
  const plugin = {
    ...base,
    id: "plugin_n",
    name: "forge",
    source: "marketplace" as const,
    marketplace: "acme",
    url: "https://example.com/p.git",
    sha: "0123456789abcdef",
    nativeBehind: true,
    community: false,
    autoUpdate: { by: null, scanned: false },
    availableSha: null,
    found: null,
    history: null,
  };
  fake.plugins.approveNative.mockResolvedValue({ ok: true });
  const hook = (text: string) => ({ key: "hook:hooks/hooks.json:Stop:0:0", kind: "hook" as const, label: "Stop", text });
  fake.plugins.nativePreview.mockResolvedValue({
    sha: "0123456789abcdef",
    reviewed: "r".repeat(64),
    runsNatively: {
      before: [hook("./old.sh")],
      after: [hook("./new.sh"), { key: "file:new.sh", kind: "file", label: "new.sh", text: "rm -rf build" }],
      changed: true,
    },
  });
  mount(plugin);
  expect(screen.getByRole("listitem", { name: "forge" }).textContent).toContain("Its code changed since the revision granted conversations run natively");
  await userEvent.click(screen.getByRole("button", { name: "Approve this revision for native execution" }));
  // What it runs is on the screen before anything is approved: the hook's change and the file it now runs.
  const sheet = await screen.findByRole("dialog");
  expect(sheet.textContent).toContain("Runs natively");
  expect(sheet.textContent).toContain("./new.sh");
  expect(sheet.textContent).toContain("rm -rf build");
  expect(fake.plugins.approveNative).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(fake.plugins.approveNative).toHaveBeenCalledWith({ id: "plugin_n", sha: "0123456789abcdef", reviewed: "r".repeat(64) });
  cleanup();
  workspace.role = "member";
  try {
    mount(plugin);
    expect(screen.getByRole("listitem", { name: "forge" }).textContent).toContain("Its code changed since");
    expect(screen.queryByRole("button", { name: "Approve this revision for native execution" })).toBeNull();
  } finally {
    workspace.role = "owner";
  }
});

test("with plugin scans, Update applies at once only with a finished scan and no warning; any other scan opens the sheet", async () => {
  const by = { name: "Scanner", contact: "scans@example.com" };
  const report = {
    facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] },
    findings: [],
    lookedFor: [],
    notChecked: [],
    partial: false,
  };
  const clean = { status: "scanned" as const, scanId: "s1", verdict: "clean" as const, scanner: 1, scannedAt: "2026-12-23T00:00:00.000Z", report };
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  fake.plugins.updatePreview.mockResolvedValue({ ...noChange, scan: clean, digest: "d".repeat(64), by });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  await screen.findByText(/Updated to/);
  expect(fake.plugins.update.mock.calls[0]![0]).toMatchObject({ scan: { scanId: "s1" } });
  cleanup();
  fake.plugins.update.mockClear();
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  fake.plugins.updatePreview.mockResolvedValue({ ...noChange, scan: { status: "pending" }, digest: "d".repeat(64), by });
  mount(installed);
  await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
  await screen.findByText("Being scanned");
  expect(fake.plugins.update).not.toHaveBeenCalled();
});

test("a member's Update with a finished clean scan opens the scan to read, never the manager's update", async () => {
  workspace.role = "member";
  try {
    const report = {
      facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] },
      findings: [],
      lookedFor: [],
      notChecked: [],
      partial: false,
    };
    const clean = { status: "scanned" as const, scanId: "s1", verdict: "clean" as const, scanner: 1, scannedAt: "2026-12-23T00:00:00.000Z", report };
    fake.plugins.updatePreview.mockResolvedValue({ ...noChange, scan: clean, digest: "d".repeat(64), by: { name: "Scanner", contact: "scans@example.com" } });
    mount(installed);
    await userEvent.click(screen.getByRole("button", { name: "Update law-firm" }));
    await screen.findByRole("dialog");
    expect(fake.plugins.update).not.toHaveBeenCalled();
  } finally {
    workspace.role = "owner";
  }
});

test("Set up is offered for a plugin whose only addable part is a local server", () => {
  mount({
    ...installed,
    available: { skills: [], agents: [], mcpServers: [{ name: "notes", type: "stdio", settings: [], entry: { command: "./server.mjs", args: [] } }] },
  } as typeof installed);
  expect(screen.getByRole("button", { name: "Set up law-firm" })).toBeTruthy();
});

test("a manager's row says Stem reads the newer version, then for whom it found changes; nothing found says nothing", () => {
  const plugin = {
    ...base,
    id: "plugin_r",
    name: "law-firm",
    source: "marketplace" as const,
    marketplace: "acme",
    url: "https://example.com/p.git",
    sha: "0123456789abcdef",
  };
  const found = { sha: "f".repeat(40), version: "1.1.0", reason: null, uses: [{ kind: "workflow", name: "Replies", owner: "Ana" }] };
  mount({ ...plugin, found: { ...found, status: "reading", people: [] } });
  expect(screen.getByRole("listitem", { name: "law-firm" }).textContent).toContain("Stem is reading 1.1.0…");
  cleanup();
  mount({ ...plugin, found: { ...found, status: "drafted", people: ["Ana", "Bo"] } });
  expect(screen.getByRole("listitem", { name: "law-firm" }).textContent).toContain("1.1.0 is available. Stem found changes for 2 people.");
  cleanup();
  mount({ ...plugin, found: { ...found, status: "nothingToChange", people: [] } });
  expect(screen.getByRole("listitem", { name: "law-firm" }).textContent).not.toContain("Stem");
});

test("a plugin's history, folded under one line: its updates, what Stem read, who approved or declined, and what was dropped", () => {
  const plugin = {
    ...base,
    id: "plugin_h",
    name: "law-firm",
    source: "marketplace" as const,
    marketplace: "acme",
    url: "https://example.com/p.git",
    sha: "0123456789abcdef",
  };
  const at = new Date("2026-12-20T10:00:00Z");
  const read = { kind: "read" as const, at, reason: null, noNotes: false, people: [], decided: [], dropped: [] };
  mount({
    ...plugin,
    history: [
      { kind: "updated", at, version: "1.2.0", by: null, auto: true },
      { ...read, version: "1.2.0", status: "nothingUsed" },
      { kind: "updated", at, version: "1.1.0", by: "Mia", auto: false },
      {
        ...read,
        version: "1.1.0",
        status: "drafted",
        noNotes: true,
        people: ["Ana", "Bo"],
        decided: [
          { name: "Ana", decision: "approved" },
          { name: "Bo", decision: "declined" },
        ],
        dropped: [{ name: "Ana", item: "Replies" }],
      },
      { ...read, version: "1.0.2", status: "drafted" },
      { ...read, version: "1.0.1", status: "failed", reason: "budget" },
    ],
  });
  const history = screen.getByText("History").closest("details")!;
  expect(history.open).toBe(false);
  expect([...history.querySelectorAll("li")].map((li) => li.querySelector("span")!.textContent)).toEqual([
    "Updated to 1.2.0 by itself",
    "Stem: nothing in this workspace uses what changed in 1.2.0.",
    "Updated to 1.1.0 by Mia",
    "Stem read 1.1.0: changes for Ana and Bo.No release notes.Ana approved · Bo declinedA change for Ana was dropped: Replies changed since Stem read it.",
    "Stem read 1.0.2: its changes were dropped before anyone was asked.",
    "Stem couldn't read 1.0.1: budget.",
  ]);
  cleanup();
  // No history (a member's list, or nothing yet): no disclosure.
  mount({ ...plugin, history: null });
  expect(screen.queryByText("History")).toBeNull();
});
