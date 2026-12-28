// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
const { RunnerToolSheet } = await import("./RunnerToolSheet.tsx");
type Tool = NonNullable<Parameters<typeof RunnerToolSheet>[0]["tool"]>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

// jsdom has no layout: a Select's open list scrolls its option into view.
Element.prototype.scrollIntoView = () => {};
/** Picks `option` in the Select `label`, by its keyboard. */
async function pick(user: UserEvent, label: string, option: string) {
  screen.getByRole("combobox", { name: label }).focus();
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("option", { name: option }));
}

const digest = `sha256:${"a".repeat(64)}`;
const tool = {
  id: "tool_notes",
  name: "notes",
  kind: "runner",
  actions: [],
  disabled: [],
  actionsError: "The files of the plugin law-firm have the digest sha256:b, not sha256:a that this runner allowed.",
  actionsLeftOut: [],
  runnerId: "runner_1",
  runnerTool: null,
  plugin: { id: "plugin_1", name: "law-firm" },
  pluginServer: { plugin: "law-firm", server: "notes", entry: { command: "npx", args: ["-y", "notes-mcp"] }, digest, commandIsFile: false },
} as unknown as Tool;

function sheet(shown: Tool, kind: "container" | "bare" | "unknown" = "container") {
  fake.runners.list.mockResolvedValue([
    runnerRow({ id: "runner_1", name: "Workstation", kind, tools: ["notes", "files"] }),
    runnerRow({ id: "runner_2", name: "Laptop", kind }),
  ]);
  fake.tools.pollable.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunnerToolSheet tool={shown} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
}

test("a plugin's stdio server shows its command, its digest, the allow-plugin line to copy and the runner's last refusal", async () => {
  sheet(tool);
  expect(screen.getByText("npx -y notes-mcp")).toBeTruthy();
  expect(screen.getByText(digest)).toBeTruthy();
  expect(await screen.findByText(`sudo docker exec -it dispand-runner dispand-runner allow-plugin tool_notes law-firm@${digest}`)).toBeTruthy();
  expect(screen.getByRole("note").textContent).toBe(
    "Its command isn't one of the plugin's files: allowing it covers the command line, not what that command runs or downloads.",
  );
  expect(screen.getByRole("status").textContent).toContain("that this runner allowed");
  // No server of the runner's own to pick.
  expect(screen.queryByLabelText("MCP server")).toBeNull();
});

test("a command that is a file of the plugin carries no warning", () => {
  sheet({ ...tool, pluginServer: { ...tool.pluginServer!, entry: { command: "./server.mjs" }, commandIsFile: true } });
  expect(screen.getByText("./server.mjs")).toBeTruthy();
  expect(screen.queryByRole("note")).toBeNull();
});

test("a tool whose plugin no longer offers its server says so, and can be pointed at one of the runner's own servers", () => {
  sheet({ ...tool, pluginServer: null, actionsError: null });
  expect(
    screen.getByText(
      "A stdio server its plugin no longer offers, or keeps no files for: update the plugin, or point this tool at one of the runner's own MCP servers.",
    ),
  ).toBeTruthy();
  expect(screen.getByLabelText("MCP server")).toBeTruthy();
  expect(screen.queryByText(/dispand-runner allow-plugin/)).toBeNull();
});

test("RunnerToolSheet › the allow-plugin line follows the runner's kind: in its container, on the bare install, or both", async () => {
  const line = `allow-plugin tool_notes law-firm@${digest}`;
  for (const [kind, shown] of [
    ["container", [`sudo docker exec -it dispand-runner dispand-runner ${line}`]],
    ["bare", [`dispand-runner ${line}`]],
    ["unknown", [`sudo docker exec -it dispand-runner dispand-runner ${line}`, `dispand-runner ${line}`]],
  ] as const) {
    sheet(tool, kind);
    // Until the runners load, its kind is unknown: both ways.
    await waitFor(() => expect(screen.getAllByText(/allow-plugin tool_notes/).map((e) => e.textContent)).toEqual(shown));
    cleanup();
  }
});

test("a rename sends the name alone: the runner and server may have changed since the sheet opened", async () => {
  fake.tools.update.mockResolvedValue(tool);
  sheet({ ...tool, runnerTool: "notes", plugin: null, pluginServer: null, actionsError: null });
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Name"), " 2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_notes", name: "notes 2" });
});

test("another server or runner is sent as one place, and a plugin's server names its runner alone", async () => {
  const own = { ...tool, runnerTool: "notes", plugin: null, pluginServer: null, actionsError: null };
  fake.tools.update.mockResolvedValue(tool);
  const user = userEvent.setup();
  sheet(own);
  await screen.findAllByText("Workstation");
  await pick(user, "MCP server", "files");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_notes", runnerId: "runner_1", runnerTool: "files" });
  cleanup();
  sheet(tool);
  await screen.findAllByText("Workstation");
  await pick(user, "Runner", "Laptop");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[1]![0]).toEqual({ id: "tool_notes", runnerId: "runner_2" });
});

test("a plugin's server is added on another runner as another tool; the sheet hands it over", async () => {
  const added = { ...tool, id: "tool_laptop", name: "notes (Laptop)", runnerId: "runner_2" } as Tool;
  fake.plugins.addServer.mockResolvedValue(added);
  const onSaved = vi.fn();
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_1", name: "Workstation" }), runnerRow({ id: "runner_2", name: "Laptop" })]);
  fake.tools.pollable.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunnerToolSheet tool={tool} onClose={() => {}} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await screen.findAllByText("Workstation");
  await pick(user, "Add it on another runner", "Laptop");
  await user.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(added));
  expect(fake.plugins.addServer.mock.calls[0]![0]).toEqual({ pluginId: "plugin_1", server: "notes", runnerId: "runner_2", digest });
});

test("adding on another runner waits until the tool's own edits are saved", async () => {
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_1", name: "Workstation" }), runnerRow({ id: "runner_2", name: "Laptop" })]);
  fake.tools.pollable.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunnerToolSheet tool={tool} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await screen.findByLabelText("Add it on another runner");
  await user.type(screen.getByLabelText("Name"), " 2");
  expect(screen.queryByLabelText("Add it on another runner")).toBeNull();
});
