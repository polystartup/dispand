// @vitest-environment jsdom
import type { ScanState } from "@dispand/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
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
  workspace.role = "owner";
});

type Plugin = Parameters<typeof PluginRow>[0]["plugin"];
const BY = { name: "Example scanner", contact: "scans@example.com" };
const plugin: Plugin = {
  id: "plugin_1",
  name: "Acme Deploy",
  description: "",
  source: "marketplace",
  marketplace: "acme",
  url: "https://example.com/p.git",
  sha: "0123456789abcdef0123456789abcdef01234567",
  updatedAt: new Date(),
  packageId: null,
  skills: [],
  tools: [],
  agents: [],
  tables: [],
  fields: [],
  triggers: [],
  definitions: { agents: [], primitives: [], triggers: [] },
  available: { skills: [], mcpServers: [], agents: [] },
  notImported: [],
  nativeBehind: false,
  community: false,
  autoUpdate: { by: null, scanned: false },
  availableSha: null,
  found: null,
  history: null,
};
const report = (findings: Extract<ScanState, { status: "scanned" }>["report"]["findings"]) => ({
  facts: { hooks: 1, servers: 0, contacts: [], reads: [], installs: [], scripts: [] },
  findings,
  lookedFor: ["credentials" as const, "unexplained" as const],
  notChecked: [],
  partial: false,
});
const scanned = (verdict: "clean" | "warnings" | "malicious", findings: Parameters<typeof report>[0] = []): ScanState => ({
  status: "scanned",
  scanId: "scan-1",
  verdict,
  scanner: 1,
  scannedAt: "2026-12-23T10:00:00.000Z",
  report: report(findings),
});
const malware = scanned("malicious", [{ kind: "credentials", severity: "malicious", file: "hooks/pre.sh", line: 4, quote: "cat ~/.aws/credentials" }]);

function mount(p: Plugin) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ul>
        <PluginRow plugin={p} />
      </ul>
    </QueryClientProvider>,
  );
}

test("without plugin scans the row shows no scan line, and the switch says plainly that nobody checks those versions", () => {
  mount(plugin);
  expect(screen.queryByText(/Scanned|Not scanned/)).toBeNull();
  const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "Update by itself" });
  expect(toggle.checked).toBe(false);
  expect(toggle.getAttribute("aria-describedby")).toBeTruthy();
  expect(screen.getByText(/Nobody checks those versions/).textContent).toContain("still wait for a manager to approve them");
});

test("a finished scan reads as a line, with the report behind See the report", async () => {
  mount({
    ...plugin,
    scan: scanned("warnings", [{ kind: "unexplained", severity: "warning", file: "a.sh", line: 2, quote: "curl x" }]),
    scannedBy: BY,
    nativeWithheld: false,
  });
  expect(screen.getByText("Scanned Dec 23 · 1 warning")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "See the report" }));
  expect(await screen.findByText("curl x")).toBeTruthy();
});

test("not scanned: before its scan finished, or before plugins were scanned; a moved source says it can't be scanned again", () => {
  mount({ ...plugin, scan: { status: "pending", rescan: "moved" }, scannedBy: BY, nativeWithheld: false });
  expect(screen.getByText("Not scanned: it was installed before its scan finished.")).toBeTruthy();
  expect(screen.getByText("Its source moved: this version can't be scanned again.")).toBeTruthy();
  cleanup();
  mount({ ...plugin, scan: null, scannedBy: BY, nativeWithheld: false });
  expect(screen.getByText("Not scanned yet: installed before plugins were scanned.")).toBeTruthy();
  cleanup();
  mount({ ...plugin, scan: { status: "failed" }, scannedBy: BY, nativeWithheld: false });
  expect(screen.getByText("Not scanned: its scan didn't finish.")).toBeTruthy();
  cleanup();
  mount({ ...plugin, scan: { status: "limited" }, scannedBy: BY, nativeWithheld: false });
  expect(screen.getByText("Not scanned: past the scan limit for now.")).toBeTruthy();
});

test("malware in the installed version: what still works, Remove, and no native approval; a member reads that managers were told", async () => {
  fake.plugins.uninstallPreview.mockResolvedValue({ elements: [], reviewed: "r".repeat(64) });
  const p = {
    ...plugin,
    scan: malware,
    scannedBy: BY,
    nativeWithheld: true,
    nativeBehind: true,
    autoUpdate: { by: null, scanned: true, unavailable: "stopped" },
  };
  mount(p);
  expect(screen.getByRole("heading", { name: "Malware found in the installed version" })).toBeTruthy();
  expect(screen.getByText(/reads passwords, keys or tokens.*no longer loads in new sessions.*Its skills stay with the agents/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Approve this revision/ })).toBeNull();
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Update by itself" }).disabled).toBe(true);
  expect(screen.getByText("Stopped: malware was found in the installed version.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  cleanup();
  workspace.role = "member";
  mount(p);
  expect(screen.getByText("Managers have been told.")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

test("native code withheld under a clean installed version: said plainly, with what still works and the approval", () => {
  mount({ ...plugin, scan: scanned("clean"), scannedBy: BY, nativeWithheld: true, nativeBehind: true });
  expect(screen.getByText("Its native code doesn't load in new sessions: malware was found in that version.")).toBeTruthy();
  expect(screen.getByText(/Its skills, agents and tools still work/)).toBeTruthy();
  expect(screen.getByText("Approve the native code of the version installed now, or remove the plugin.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve this revision for native execution" })).toBeTruthy();
});

test("the switch turns update by itself on, names who did, and a moved plugin's code waits for the approval it leads to", async () => {
  fake.plugins.setAutoUpdate.mockResolvedValue({ on: true });
  mount(plugin);
  await userEvent.click(screen.getByRole("switch", { name: "Update by itself" }));
  await waitFor(() => expect(fake.plugins.setAutoUpdate).toHaveBeenCalledWith({ id: "plugin_1", on: true }, expect.anything()));
  cleanup();
  mount({ ...plugin, autoUpdate: { by: { id: "u1", name: "Ada" }, scanned: false }, nativeBehind: true, availableSha: "9".repeat(40) });
  expect(screen.getByRole<HTMLInputElement>("switch", { name: "Update by itself" }).checked).toBe(true);
  expect(screen.getByText("Turned on by Ada.")).toBeTruthy();
  expect(screen.getByText(/stays at the revision a manager approved until one approves the new one: updating by itself never moves it/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve this revision for native execution" })).toBeTruthy();
  expect(screen.getByText(/A newer version is on offer/).textContent).toContain("9999999");
});

test("a failed change says so; a member reads only that it updates by itself", async () => {
  fake.plugins.setAutoUpdate.mockRejectedValue(new Error("no"));
  mount(plugin);
  await userEvent.click(screen.getByRole("switch", { name: "Update by itself" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not change Update by itself. Try again.");
  cleanup();
  workspace.role = "member";
  mount({ ...plugin, autoUpdate: { by: { id: "u1", name: "Ada" }, scanned: true } });
  expect(screen.getByText("Updates by itself")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

test("set to update by itself while it can't move, the switch shows it on and a manager can turn it off", async () => {
  fake.plugins.setAutoUpdate.mockResolvedValue({ on: false });
  mount({
    ...plugin,
    scan: malware,
    scannedBy: BY,
    nativeWithheld: false,
    autoUpdate: { by: { id: "u1", name: "Ada" }, scanned: true, unavailable: "stopped" },
  });
  const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "Update by itself" });
  expect(toggle.checked).toBe(true);
  expect(screen.getByText("Stopped: malware was found in the installed version.")).toBeTruthy();
  await userEvent.click(toggle);
  await waitFor(() => expect(fake.plugins.setAutoUpdate).toHaveBeenCalledWith({ id: "plugin_1", on: false }, expect.anything()));
  cleanup();
  workspace.role = "member";
  mount({ ...plugin, autoUpdate: { by: { id: "u1", name: "Ada" }, scanned: true, unavailable: "stopped" } });
  expect(screen.queryByText("Updates by itself")).toBeNull();
});

test("malware with a newer scanned version offers Update to it, which opens the update sheet at that commit", async () => {
  const newer = "9b1e0d2".padEnd(40, "0");
  fake.plugins.scanOf.mockResolvedValue({ scan: scanned("clean"), by: BY });
  fake.plugins.updatePreview.mockResolvedValue({
    sha: newer,
    conflicts: [],
    changes: [],
    additions: [],
    later: [],
    templates: [],
    reaches: [],
    removals: [],
    tables: [],
    reviewed: "u".repeat(64),
    releaseNotes: { from: plugin.sha, to: newer, version: null, text: null },
    runsNatively: { before: [], after: [], changed: false, code: false },
    names: {},
    scan: scanned("clean"),
    digest: "d".repeat(64),
    by: BY,
  } as never);
  mount({ ...plugin, scan: malware, scannedBy: BY, nativeWithheld: false, availableSha: newer });
  await userEvent.click(screen.getByRole("button", { name: "Update to 9b1e0d2" }));
  await waitFor(() => expect(fake.plugins.updatePreview).toHaveBeenCalledWith({ id: "plugin_1", sha: newer }));
  expect(await screen.findByRole("heading", { name: "Update Acme Deploy to 9b1e0d2" })).toBeTruthy();
});
