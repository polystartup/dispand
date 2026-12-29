// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ScanFinding, ScanState } from "@dispand/domain";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const workspace = { role: "owner" as "owner" | "manager" | "member" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "Acme", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
type Preview = import("../../test/fake-api.ts").Outputs["plugins"]["preview"];
type UpdatePreview = import("../../test/fake-api.ts").Outputs["plugins"]["updatePreview"];
const { PluginInstallSheet } = await import("./PluginInstallSheet.tsx");
const { PluginUpdateSheet } = await import("./PluginUpdateSheet.tsx");

const DIGEST = "d".repeat(64);
const BY = { name: "Scanner", contact: "scans@example.com" };
const REPORT = {
  facts: { hooks: 2, servers: 1, contacts: ["api.acme.dev"], reads: ["ACME_TOKEN"], installs: [], scripts: [] },
  notChecked: [],
  partial: false,
};
const LOOKED = ["fetched", "obfuscated", "destructive", "persists", "credentials", "otherTools", "conversation", "unexplained", "tracker"] as const;

const finding = (over: Partial<ScanFinding> = {}): ScanFinding => ({
  kind: "unexplained",
  severity: "warning",
  file: "hooks/post.sh",
  line: 12,
  quote: "curl -d x",
  ...over,
});
const scanned = (findings: ScanFinding[], verdict: "clean" | "notes" | "warnings" | "malicious" = "warnings"): ScanState => ({
  status: "scanned",
  scanId: `scan-${verdict}`,
  verdict,
  scanner: 3,
  scannedAt: "2026-12-23T10:00:00.000Z",
  report: { ...REPORT, findings, lookedFor: [...LOOKED] },
});

const preview = (scan?: ScanState): Preview =>
  ({
    runsNatively: [],
    skills: [{ name: "deploy", description: "Deploys." }],
    mcpServers: [],
    agents: [],
    definitions: { primitives: [], agents: [], triggers: [] },
    notImported: [],
    reviewed: "r".repeat(64),
    nativeAvailable: false,
    community: false,
    ...(scan ? { scan, digest: DIGEST, by: BY } : {}),
  }) as Preview;

beforeEach(() => {
  workspace.role = "owner";
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.install.mockResolvedValue({ pluginId: "plugin_1", toolIds: [], agentIds: [], setup: undefined });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function openInstall() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginInstallSheet marketplaceId="mkt_1" entryName="acme" description="Deploys your site to Acme from a chat." onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const SHA = "4f2a9c1".padEnd(40, "0");
const offered = { sha: SHA, scan: scanned([finding({ kind: "vulnerable", severity: "note" })], "notes") };

test("while the scan runs, Install the scanned version reads that commit, and the install sends it", async () => {
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  fake.plugins.preview.mockImplementation(async (input: { sha?: string }) =>
    input.sha ? preview(scanned([], "clean")) : { ...preview({ status: "pending" }), scannedVersion: offered },
  );
  openInstall();
  const pick = await screen.findByRole("button", { name: "Install the scanned version" });
  expect(screen.getByText("4f2a9c1 · scanned Dec 23 · 1 note")).toBeTruthy();
  expect(screen.getByText("Or wait: Install turns on when the scan finishes.")).toBeTruthy();
  await userEvent.click(pick);
  expect(await screen.findByRole("heading", { name: "Install acme · 4f2a9c1" })).toBeTruthy();
  await userEvent.click(await screen.findByRole("button", { name: "Install" }));
  await waitFor(() => expect(fake.plugins.install).toHaveBeenCalled());
  expect(fake.plugins.install.mock.calls[0]![0]).toMatchObject({ sha: SHA, scan: { scanId: "scan-clean" } });
});

test("a scanned version that reads differently today says its scan doesn't apply", async () => {
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  fake.plugins.preview.mockImplementation(async (input: { sha?: string }) =>
    input.sha ? preview({ status: "pending" }) : { ...preview({ status: "pending" }), scannedVersion: offered },
  );
  openInstall();
  await userEvent.click(await screen.findByRole("button", { name: "Install the scanned version" }));
  expect(await screen.findByText("This version reads differently under the marketplace's listing today, so its scan doesn't apply.")).toBeTruthy();
  expect(screen.getByText("Install turns on when the scan finishes.")).toBeTruthy();
});

const updatePreview = (scan: ScanState, more: object = {}) =>
  ({
    sha: "b".repeat(40),
    conflicts: [],
    changes: [],
    additions: [],
    later: [],
    templates: [],
    reaches: [],
    removals: [],
    tables: [],
    reviewed: "u".repeat(64),
    releaseNotes: { from: "a".repeat(40), to: "b".repeat(40), version: null, text: null },
    runsNatively: { before: [], after: [], changed: false, code: false },
    names: {},
    scan,
    digest: DIGEST,
    by: BY,
    ...more,
  }) as UpdatePreview;

test("the update sheet offers Update to the scanned version, and updates at that commit", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: { status: "pending" }, by: BY });
  fake.plugins.updatePreview.mockResolvedValue(updatePreview(scanned([], "clean"), { sha: SHA, reviewed: "v".repeat(64) }));
  fake.plugins.update.mockResolvedValue({ sha: SHA });
  const onUpdated = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet
        id="plugin_1"
        name="acme"
        preview={updatePreview({ status: "pending" }, { scannedVersion: offered })}
        onClose={vi.fn()}
        onUpdated={onUpdated}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Or wait: Update turns on when the scan finishes.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Update to the scanned version" }));
  await waitFor(() => expect(fake.plugins.updatePreview).toHaveBeenCalledWith({ id: "plugin_1", scanAgain: false, sha: SHA }));
  expect(await screen.findByRole("heading", { name: "Update acme to 4f2a9c1" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  await waitFor(() => expect(fake.plugins.update).toHaveBeenCalled());
  expect(fake.plugins.update.mock.calls[0]![0]).toMatchObject({ id: "plugin_1", sha: SHA, reviewed: "v".repeat(64), scan: { scanId: "scan-clean" } });
});
