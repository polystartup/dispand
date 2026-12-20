// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Native = import("../../test/fake-api.ts").Outputs["runners"]["plugins"];
type Report = import("../../test/fake-api.ts").Outputs["runners"]["workspacePlugin"];
type Source = import("../../test/fake-api.ts").Outputs["runners"]["workspaceSkills"][number];
const { NativePluginAction, NativePluginReview, NativeTargetPicker, NativeWorkspaceSkills, useNativeTargets } = await import("./NativeSkills.tsx");
const { PluginInstallSheet } = await import("./PluginInstallSheet.tsx");

// A file's first render loads its components cold: on a busy machine (the suite runs files in
// parallel) its first wait takes over Testing Library's default 1 s. The config gives each test
// 30 s; this file's waits get most of it.
configure({ asyncUtilTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const harness = {
  id: "h1",
  ownerId: "owner_1",
  type: "cli" as const,
  name: "Review",
  runnerId: "r1",
  kind: "codex" as const,
  permissionMode: "default" as const,
};
const runner = {
  id: "r1",
  name: "Workstation",
  status: "online" as const,
  kind: "bare" as const,
  runnerUpdate: "unavailable" as const,
  clis: {},
  tools: [],
  planLimits: {},
  lastSeenAt: null,
};
const target: NonNullable<Native["targets"]>[number] = { harness: "codex", available: true, add: true, remove: true };
const plugin: Source = {
  resource: { kind: "plugin", id: "plugin_1" },
  name: "Review tools",
  nativeName: "dispand-plugin_1",
  sourceKey: "pinned-source",
  skills: ["review", "check"],
  unavailable: null,
  nativeWanted: false,
  community: false,
  nativeDeclined: [],
};
const standalone: Source = {
  resource: { kind: "skill", id: "skillpkg_1" },
  name: "Writing",
  nativeName: "dispand-skillpkg_1",
  sourceKey: "workspace:content",
  skills: ["writing"],
  unavailable: null,
  nativeWanted: false,
  community: false,
  nativeDeclined: [],
};

function mount(node: React.ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>{node}</QueryClientProvider>,
  );
}

test("target checkboxes deduplicate shared native accounts and disable unavailable pairs", async () => {
  fake.runners.plugins.mockResolvedValue({ targets: [target] });
  const onChange = vi.fn();
  function Picker() {
    const targets = useNativeTargets([harness, { ...harness, id: "h2", name: "Other agent" }, { ...harness, id: "h3", kind: "claude-code" }], [runner]);
    return <NativeTargetPicker targets={targets} selected={new Set()} onChange={onChange} />;
  }
  mount(<Picker />);
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Workstation \/ Codex/ }).disabled).toBe(false));
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Workstation \/ Claude Code/ }).disabled).toBe(true);
  await userEvent.click(screen.getByRole("checkbox", { name: /Workstation \/ Codex/ }));
  expect(onChange).toHaveBeenCalledWith("h1");
  expect(fake.runners.plugins).toHaveBeenCalledTimes(1);
});

test("native apply uses the reviewed revision, preserves partial outcomes and cannot repeat automatically", async () => {
  fake.runners.workspacePlugin
    .mockResolvedValueOnce({ revision: "reviewed123", blocked: false, changes: [{ harness: "codex", name: "dispand-plugin_1", action: "install" }] })
    .mockResolvedValueOnce({ error: "One native target failed", results: [{ harness: "codex", name: "dispand-plugin_1", status: "failed" }] });
  mount(
    <NativePluginAction
      harnessId="h1"
      resource={{ kind: "plugin", id: "plugin_1" }}
      name="Review tools"
      action="add"
      sourceKey="pinned-source"
      onDone={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Apply native install" }).disabled).toBe(false));
  expect(screen.getByText(/including skills you did not import/)).toBeTruthy();
  expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "Apply native install" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "One native target failed");
  expect(screen.getByLabelText("Native results").textContent).toContain("codex: failed");
  expect(fake.runners.workspacePlugin.mock.calls[1]![0]).toEqual({
    harnessIds: ["h1"],
    resource: { kind: "plugin", id: "plugin_1" },
    action: "add",
    dryRun: false,
    revision: "reviewed123",
    sourceKey: "pinned-source",
  });
  expect(screen.queryByRole("button", { name: "Apply native install" })).toBeNull();
  expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(2);
});

test("an apply the runner blocks is not shown as done", async () => {
  fake.runners.workspacePlugin.mockResolvedValueOnce({ revision: "reviewed123", blocked: false }).mockResolvedValueOnce({ blocked: true });
  mount(<NativePluginAction harnessId="h1" resource={{ kind: "plugin", id: "plugin_1" }} name="Review tools" action="add" onDone={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Apply native install" }).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Apply native install" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

test("harness inventory offers whole-plugin uninstall and standalone workspace installation", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([plugin, standalone]);
  fake.runners.plugins.mockResolvedValue({
    targets: [target],
    packages: [{ name: "already-managed", sourceKey: "pinned-source", harness: "codex", installed: true, enabled: true, pending: false }],
  });
  fake.runners.workspacePlugin.mockResolvedValue({ revision: "standalone-preview", blocked: false, changes: [] });
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  const row = (await screen.findByText("Review tools · whole plugin")).closest("li")!;
  expect(row.textContent).toContain("review, check");
  expect(row.textContent).toContain("Native skills available");
  expect(within(row).getByRole("button", { name: "Uninstall natively" })).toBeTruthy();
  expect(within(row).getByRole<HTMLButtonElement>("button", { name: "Install natively" }).disabled).toBe(true);
  const own = (await screen.findByText("Writing")).closest("li")!;
  await userEvent.click(within(own).getByRole("button", { name: "Install natively" }));
  expect(await screen.findByText(/skills-only native plugin through Skillshare/)).toBeTruthy();
  await waitFor(() =>
    expect(fake.runners.workspacePlugin).toHaveBeenCalledWith({
      harnessIds: ["h1"],
      resource: { kind: "skill", id: "skillpkg_1" },
      action: "add",
      dryRun: true,
      sourceKey: "workspace:content",
    }),
  );
});

test("an install refused as changed lists the workspace's skills again on close, to be looked at again", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([standalone]);
  fake.runners.plugins.mockResolvedValue({ targets: [target], packages: [] });
  fake.runners.workspacePlugin
    .mockResolvedValueOnce({ revision: "standalone-preview", blocked: false, changes: [] })
    .mockRejectedValueOnce(new ORPCError("CONFLICT", { message: "Writing changed since you reviewed it: look at it again before installing." }));
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  const own = (await screen.findByText("Writing")).closest("li")!;
  await userEvent.click(within(own).getByRole("button", { name: "Install natively" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Apply native install" }).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Apply native install" }));
  expect((await screen.findByRole("alert")).textContent).toContain("changed since you reviewed it");
  expect(fake.runners.workspacePlugin.mock.calls[1]![0]).toMatchObject({ dryRun: false, revision: "standalone-preview", sourceKey: "workspace:content" });
  fake.runners.workspaceSkills.mockResolvedValue([{ ...standalone, sourceKey: "workspace:edited" }]);
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(fake.runners.workspaceSkills).toHaveBeenCalledTimes(2));
  await userEvent.click(within((await screen.findByText("Writing")).closest("li")!).getByRole("button", { name: "Install natively" }));
  await waitFor(() => expect(fake.runners.workspacePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: true, sourceKey: "workspace:edited" })));
});

const claudeHarness = { ...harness, id: "h2", name: "Claude", kind: "claude-code" as const };

async function openInstallSheet(harnessRows = [harness, claudeHarness], runnerRows = [runner]) {
  fake.plugins.preview.mockResolvedValue({
    runsNatively: [],
    reviewed: "workspace-preview",
    nativeAvailable: true,
    community: false,
    skills: [{ name: "review", description: "Review changes" }],
    agents: [],
    mcpServers: [],
    notImported: [],
    definitions: { agents: [], primitives: [], triggers: [] },
  });
  fake.harnesses.list.mockResolvedValue(harnessRows);
  fake.runners.list.mockResolvedValue(runnerRows);
  fake.runners.plugins.mockResolvedValue({ targets: [target, { ...target, harness: "claude-code" as const }] });
  fake.plugins.install.mockResolvedValue({ pluginId: "plugin_1", agentIds: [], toolIds: [], setup: undefined, sourceKey: "installed-source" });
  const close = vi.fn();
  mount(<PluginInstallSheet marketplaceId="m1" entryName="reviews" onClose={close} />);
  expect(await screen.findByRole("checkbox", { name: /Install the complete native plugin/ })).toHaveProperty("checked", true);
  const count = new Set(harnessRows.map((h) => `${h.runnerId}/${h.kind}`)).size;
  await waitFor(() => expect(screen.getByRole("group", { name: "Install on runner / harness pairs" }).querySelectorAll("input")).toHaveLength(count));
  for (const pair of screen.getByRole("group", { name: "Install on runner / harness pairs" }).querySelectorAll("input")) {
    await waitFor(() => expect(pair.disabled).toBe(false));
    expect(pair).toHaveProperty("checked", true);
  }
  return close;
}

async function installSheet(harnessRows = [harness, claudeHarness], runnerRows = [runner]) {
  const close = await openInstallSheet(harnessRows, runnerRows);
  await userEvent.click(screen.getByRole("button", { name: "Install" }));
  return close;
}

test("one Install click batches the runner's targets and shows individual progress and partial success", async () => {
  let finish!: (report: Report) => void;
  fake.runners.workspacePlugin.mockResolvedValueOnce({ revision: "native-preview", blocked: false, changes: [] }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const close = await installSheet();
  const list = await screen.findByRole("list", { name: "Native installations" });
  await waitFor(() => expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(2));
  expect(
    within(list)
      .getAllByRole("status")
      .map((node) => node.textContent),
  ).toEqual(["Installing…", "Installing…"]);
  expect(screen.queryByRole("button", { name: "Apply native install" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Next target" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled).toBe(true);
  expect(fake.runners.workspacePlugin.mock.calls.map(([input]) => input)).toEqual([
    // The commit the install's review covered, carried to both: a plugin updated since isn't installed natively.
    { harnessIds: ["h1", "h2"], resource: { kind: "plugin", id: "plugin_1" }, action: "add", dryRun: true, sourceKey: "installed-source" },
    {
      harnessIds: ["h1", "h2"],
      resource: { kind: "plugin", id: "plugin_1" },
      action: "add",
      dryRun: false,
      revision: "native-preview",
      sourceKey: "installed-source",
    },
  ]);
  finish({
    error: "One native target failed",
    results: [
      { harness: "codex", name: "dispand-plugin_1", status: "installed" },
      { harness: "claude-code", name: "dispand-plugin_1", status: "failed" },
    ],
  });
  await waitFor(() =>
    expect(
      within(list)
        .getAllByRole("status")
        .map((node) => node.textContent),
    ).toEqual(["Installed", "Failed"]),
  );
  expect(within(list).getByText("Review")).toBeTruthy();
  expect(within(list).getByText("Claude")).toBeTruthy();
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "One native target failed");
  expect(fake.plugins.install).toHaveBeenCalledTimes(1);
  expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(close).toHaveBeenCalledTimes(1);
});

test("selected runners install independently without retrying a failed runner or importing twice", async () => {
  const second = { ...claudeHarness, runnerId: "r2" };
  fake.runners.workspacePlugin.mockImplementation(async (input) => {
    if (input.harnessIds.includes("h1")) throw new ORPCError("CONFLICT", { message: "Runner unavailable" });
    return input.dryRun ? { revision: "runner-two", blocked: false } : { results: [{ harness: "claude-code", name: "dispand-plugin_1", status: "installed" }] };
  });
  await installSheet([harness, second], [runner, { ...runner, id: "r2", name: "Second" }]);
  const list = await screen.findByRole("list", { name: "Native installations" });
  await waitFor(() =>
    expect(
      within(list)
        .getAllByRole("status")
        .map((node) => node.textContent),
    ).toEqual(["Failed", "Installed"]),
  );
  expect(fake.plugins.install).toHaveBeenCalledTimes(1);
  expect(fake.runners.workspacePlugin.mock.calls.map(([input]) => input.harnessIds)).toEqual([["h1"], ["h2"], ["h2"]]);
});

test("a failed apply preserves a known existing installation and never retries", async () => {
  fake.runners.workspacePlugin
    .mockResolvedValueOnce({ revision: "native-preview", results: [{ harness: "codex", name: "existing", status: "already_installed" }] })
    .mockRejectedValueOnce({ code: "CONFLICT", message: "Native source changed; check inventory" });
  await installSheet();
  const list = await screen.findByRole("list", { name: "Native installations" });
  await waitFor(() =>
    expect(
      within(list)
        .getAllByRole("status")
        .map((node) => node.textContent),
    ).toEqual(["Installed", "Failed"]),
  );
  expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(2);
  expect(fake.plugins.install).toHaveBeenCalledTimes(1);
});

test("blocked native setup stops before applying while keeping the workspace import", async () => {
  fake.runners.workspacePlugin.mockResolvedValue({ revision: "blocked-preview", blocked: true, error: "Native installation blocked" });
  await installSheet([harness]);
  const list = await screen.findByRole("list", { name: "Native installations" });
  await waitFor(() => expect(within(list).getByRole("status").textContent).toBe("Failed"));
  expect(fake.runners.workspacePlugin).toHaveBeenCalledTimes(1);
  expect(fake.plugins.install).toHaveBeenCalledTimes(1);
});

test("collapsed harness skills do not start runner requests; opening loads inventory", async () => {
  fake.runners.plugins.mockResolvedValue({ targets: [target], packages: [] });
  fake.runners.workspaceSkills.mockResolvedValue([]);
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  expect(fake.runners.plugins).not.toHaveBeenCalled();
  expect(fake.runners.workspaceSkills).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  await waitFor(() => expect(fake.runners.plugins).toHaveBeenCalledTimes(1));
  expect(fake.runners.workspaceSkills).toHaveBeenCalledTimes(1);
});

test("explicitly excluded harnesses stay excluded when native installation is toggled", async () => {
  await openInstallSheet();
  const claude = screen.getByRole("checkbox", { name: /Workstation \/ Claude Code/ });
  await userEvent.click(claude);
  const native = screen.getByRole("checkbox", { name: /Install the complete native plugin/ });
  await userEvent.click(native);
  await userEvent.click(native);
  expect(screen.getByRole("checkbox", { name: /Workstation \/ Claude Code/ })).toHaveProperty("checked", false);
  expect(screen.getByRole("checkbox", { name: /Workstation \/ Codex/ })).toHaveProperty("checked", true);
  fake.runners.workspacePlugin.mockResolvedValue({ revision: "preview", blocked: true });
  await userEvent.click(screen.getByRole("button", { name: "Install" }));
  await waitFor(() => expect(fake.runners.workspacePlugin).toHaveBeenCalledWith(expect.objectContaining({ harnessIds: ["h1"] })));
  // The left-out harness is recorded with the install, for a later review not to tick it there.
  expect(fake.plugins.install.mock.calls[0]![0]).toMatchObject({ nativeInstall: true, nativeDeclined: [claudeHarness.id] });
});

test("skill-only sources do not attempt a complete native installation", async () => {
  fake.plugins.preview.mockResolvedValue({
    runsNatively: [],
    reviewed: "workspace-preview",
    nativeAvailable: false,
    community: false,
    skills: [{ name: "review", description: "Review changes" }],
    agents: [],
    mcpServers: [],
    notImported: [],
    definitions: { agents: [], primitives: [], triggers: [] },
  });
  fake.harnesses.list.mockResolvedValue([harness]);
  fake.runners.list.mockResolvedValue([runner]);
  fake.runners.plugins.mockResolvedValue({ targets: [target] });
  fake.plugins.install.mockResolvedValue({ pluginId: "plugin_1", agentIds: [], toolIds: [], setup: undefined });
  const close = vi.fn();
  mount(<PluginInstallSheet marketplaceId="m1" entryName="reviews" onClose={close} />);
  const native = await screen.findByRole("checkbox", { name: /Install the complete native plugin/ });
  expect(native).toHaveProperty("checked", false);
  expect(native).toHaveProperty("disabled", true);
  await userEvent.click(screen.getByRole("button", { name: "Install" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(fake.runners.workspacePlugin).not.toHaveBeenCalled();
});

test("a plugin installed with its native part while no CLI harness exists installs now, and its native part waits", async () => {
  fake.plugins.preview.mockResolvedValue({
    runsNatively: [],
    reviewed: "workspace-preview",
    nativeAvailable: true,
    community: false,
    skills: [{ name: "review", description: "Review changes" }],
    agents: [],
    mcpServers: [],
    notImported: [],
    definitions: { agents: [], primitives: [], triggers: [] },
  });
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  fake.plugins.install.mockResolvedValue({ pluginId: "plugin_1", agentIds: [], toolIds: [], setup: undefined, sourceKey: "installed-source" });
  const close = vi.fn();
  mount(<PluginInstallSheet marketplaceId="m1" entryName="reviews" onClose={close} />);
  expect(await screen.findByRole("checkbox", { name: /Install the complete native plugin/ })).toHaveProperty("checked", true);
  expect(await screen.findByText(/it waits for a CLI harness/)).toBeTruthy();
  expect(screen.queryByText(/enable native plugin support on its runner first/)).toBeNull();
  const install = screen.getByRole<HTMLButtonElement>("button", { name: "Install" });
  await waitFor(() => expect(install.disabled).toBe(false));
  await userEvent.click(install);
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(fake.plugins.install.mock.calls[0]![0]).toMatchObject({ nativeInstall: true, skills: ["review"] });
  expect(fake.runners.workspacePlugin).not.toHaveBeenCalled();
});

const wanted: Source = {
  ...plugin,
  resource: { kind: "plugin", id: "plugin_2" },
  name: "Docs kit",
  nativeName: "dispand-plugin_2",
  sourceKey: "docs-source",
  nativeWanted: true,
  community: false,
  nativeDeclined: [],
};
const alsoWanted: Source = {
  ...wanted,
  resource: { kind: "plugin", id: "plugin_3" },
  name: "Mail kit",
  nativeName: "dispand-plugin_3",
  sourceKey: "mail-source",
};
const installedHere: Source = {
  ...wanted,
  resource: { kind: "plugin", id: "plugin_4" },
  name: "Here kit",
  nativeName: "dispand-plugin_4",
  sourceKey: "here-source",
};

/** The review's rows: name → ticked. */
const reviewRows = (list: HTMLElement) =>
  Object.fromEntries(
    within(list)
      .getAllByRole<HTMLInputElement>("checkbox")
      .map((box) => [box.closest("label")!.textContent.split("Installed")[0], box.checked]),
  );

test("the native review lists the plugins waiting on this harness, ticked when they asked for it, and installs only the ticked ones, one after the other", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([plugin, wanted, alsoWanted, installedHere, standalone]);
  fake.runners.plugins.mockResolvedValue({
    targets: [target],
    packages: [{ name: "dispand-plugin_4", sourceKey: "here-source", harness: "codex", installed: true, enabled: true, pending: false }],
  });
  fake.runners.workspacePlugin.mockImplementation(async (input) =>
    input.dryRun
      ? { revision: `preview-${input.resource.id}`, blocked: false }
      : { results: [{ harness: "codex", name: `dispand-${input.resource.id}`, status: "installed" }] },
  );
  const done = vi.fn();
  mount(<NativePluginReview harness={harness} runner={runner} onDone={done} />);
  const list = await screen.findByRole("list", { name: "Plugins waiting for native install" });
  // Already installed natively here: not listed; a standalone skill package isn't a plugin.
  expect(reviewRows(list)).toEqual({ "Review tools": false, "Docs kit": true, "Mail kit": true });
  expect(screen.getByText(/including skills you did not import/)).toBeTruthy();
  // A plugin updated while the list is open: what was listed is what installs, and the server refuses it as changed.
  fake.runners.workspaceSkills.mockResolvedValue([plugin, { ...wanted, sourceKey: "docs-moved" }, alsoWanted]);
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await waitFor(() => expect(fake.runners.workspaceSkills).toHaveBeenCalledTimes(2));
  focusManager.setFocused(undefined);
  await userEvent.click(within(list).getByRole("checkbox", { name: /Mail kit/ }));
  await userEvent.click(screen.getByRole("button", { name: "Install 1 plugin natively" }));
  const results = await screen.findByRole("list", { name: "Native installations" });
  await waitFor(() => expect(within(results).getByRole("status").textContent).toBe("Installed"));
  expect(fake.runners.workspacePlugin.mock.calls.map(([input]) => input)).toEqual([
    { harnessIds: ["h1"], resource: { kind: "plugin", id: "plugin_2" }, action: "add", dryRun: true, sourceKey: "docs-source" },
    { harnessIds: ["h1"], resource: { kind: "plugin", id: "plugin_2" }, action: "add", dryRun: false, revision: "preview-plugin_2", sourceKey: "docs-source" },
  ]);
  await userEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(done).toHaveBeenCalledTimes(1);
});

test("the native review says nothing waits, or moves on at once when it is a step of adding a harness, without asking the runner", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([standalone]);
  fake.runners.plugins.mockReturnValue(new Promise(() => {}));
  const nothing = vi.fn();
  mount(<NativePluginReview harness={harness} runner={runner} onDone={vi.fn()} onNothing={nothing} />);
  expect(await screen.findByText("No plugin is waiting for a native install on this harness.")).toBeTruthy();
  expect(nothing).toHaveBeenCalledTimes(1);
  expect(fake.runners.plugins).not.toHaveBeenCalled();
});

test("the native review moves on when every plugin with a native source is already installed here", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([wanted]);
  fake.runners.plugins.mockResolvedValue({
    targets: [target],
    packages: [{ name: "dispand-plugin_2", sourceKey: "docs-source", harness: "codex", installed: true, enabled: true, pending: false }],
  });
  const nothing = vi.fn();
  mount(<NativePluginReview harness={harness} runner={runner} onDone={vi.fn()} onNothing={nothing} />);
  await waitFor(() => expect(nothing).toHaveBeenCalledTimes(1));
});

test("a plugin left out on this runner and CLI at install is listed unticked here, and still ticked on another runner", async () => {
  const declinedHere: Source = { ...wanted, nativeDeclined: [{ runnerId: "r1", kind: "codex" }] };
  const declinedElsewhere: Source = {
    ...alsoWanted,
    nativeDeclined: [
      { runnerId: "r2", kind: "codex" },
      { runnerId: "r1", kind: "claude-code" },
    ],
  };
  fake.runners.workspaceSkills.mockResolvedValue([declinedHere, declinedElsewhere]);
  fake.runners.plugins.mockResolvedValue({ targets: [target], packages: [] });
  mount(<NativePluginReview harness={harness} runner={runner} onDone={vi.fn()} />);
  const list = await screen.findByRole("list", { name: "Plugins waiting for native install" });
  expect(within(list).getByRole("checkbox", { name: /Docs kit/ })).toHaveProperty("checked", false);
  expect(within(list).getByText(/Left out on this runner/)).toBeTruthy();
  expect(within(list).getByRole("checkbox", { name: /Mail kit/ })).toHaveProperty("checked", true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Install 1 plugin natively" })).toBeTruthy();
});

test("a harness added before a plugin is reviewed later from its native skills", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([wanted]);
  fake.runners.plugins.mockResolvedValue({ targets: [target], packages: [] });
  fake.runners.workspacePlugin
    .mockResolvedValueOnce({ revision: "later", blocked: false })
    .mockResolvedValueOnce({ results: [{ harness: "codex", name: "dispand-plugin_2", status: "installed" }] });
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  const review = screen.getByRole<HTMLButtonElement>("button", { name: "Review plugins waiting for native install" });
  await waitFor(() => expect(review.disabled).toBe(false));
  await userEvent.click(review);
  const list = await screen.findByRole("list", { name: "Plugins waiting for native install" });
  expect(within(list).getByRole("checkbox", { name: /Docs kit/ })).toHaveProperty("checked", true);
  await userEvent.click(screen.getByRole("button", { name: "Install 1 plugin natively" }));
  await waitFor(() =>
    expect(fake.runners.workspacePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: false, revision: "later", sourceKey: "docs-source" })),
  );
});

test("a community plugin or skill says so, and can't be installed natively, nor is it offered in the review", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([
    { ...plugin, community: true, nativeWanted: true },
    { ...standalone, community: true },
  ]);
  fake.runners.plugins.mockResolvedValue({ targets: [target], packages: [] });
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  expect(await screen.findByText("Community plugin.")).toBeTruthy();
  expect(screen.getByText("Community skill.")).toBeTruthy();
  for (const button of screen.getAllByRole<HTMLButtonElement>("button", { name: "Install natively" })) expect(button.disabled).toBe(true);
  cleanup();
  const nothing = vi.fn();
  mount(<NativePluginReview harness={harness} runner={runner} onDone={vi.fn()} onNothing={nothing} />);
  await waitFor(() => expect(nothing).toHaveBeenCalled());
});

test("a community plugin installed natively before it was marked says its copy still loads, and can be uninstalled", async () => {
  fake.runners.workspaceSkills.mockResolvedValue([{ ...plugin, community: true }]);
  fake.runners.plugins.mockResolvedValue({
    targets: [target],
    packages: [{ name: plugin.nativeName, harness: "codex", installed: true, enabled: true, pending: false, sourceKey: "pinned-source" }],
  });
  mount(<NativeWorkspaceSkills harness={harness} runner={runner} />);
  await userEvent.click(screen.getByText("Workspace skills on Review"));
  expect(await screen.findByText(/A copy installed earlier still loads/)).toBeTruthy();
  expect(screen.queryByText(/runs in no Job/)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Uninstall natively" }).disabled).toBe(false);
});

test("installing a community plugin says what that means and offers no native install", async () => {
  fake.plugins.preview.mockResolvedValue({
    runsNatively: [{ key: "hook:Stop", kind: "hook", label: "Stop", text: "./a.sh" }],
    reviewed: "workspace-preview",
    nativeAvailable: false,
    community: true,
    skills: [{ name: "review", description: "Review changes" }],
    agents: [],
    mcpServers: [],
    notImported: [],
    definitions: { agents: [], primitives: [], triggers: [] },
  });
  fake.harnesses.list.mockResolvedValue([harness]);
  fake.runners.list.mockResolvedValue([runner]);
  fake.runners.plugins.mockResolvedValue({ targets: [target] });
  mount(<PluginInstallSheet marketplaceId="m1" entryName="reviews" onClose={vi.fn()} />);
  expect(await screen.findByText("Community plugin.")).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: /Install the complete native plugin/ })).toBeNull();
  expect(screen.queryByText("Runs natively")).toBeNull();
});
