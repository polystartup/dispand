// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ScanFinding, ScanKind, ScanState } from "@dispand/domain";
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
const { NativeApproveSheet } = await import("./PluginNative.tsx");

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
const installButton = () => screen.getByRole("button", { name: "Install" });

test("without plugin scans the install sheet is today's: no scan block, and no scan sent", async () => {
  fake.plugins.preview.mockResolvedValue(preview());
  openInstall();
  await screen.findByText("deploy");
  expect(screen.queryByText("Being scanned")).toBeNull();
  expect(screen.queryByText(/What it says it does/)).toBeNull();
  await userEvent.click(installButton());
  await waitFor(() => expect(fake.plugins.install).toHaveBeenCalled());
  expect(fake.plugins.install.mock.calls[0]![0]).not.toHaveProperty("scan");
  expect(fake.plugins.scanOf).not.toHaveBeenCalled();
});

test("a finished scan shows the report in order, and the install names it", async () => {
  fake.plugins.preview.mockResolvedValue(
    preview(scanned([finding(), finding({ kind: "vulnerable", severity: "note", file: "package.json", line: 9, quote: '"lodash": "4.17.20"' })])),
  );
  openInstall();
  const report = await screen.findByRole("region", { name: "What we found" });
  expect(report.textContent).toContain("“Deploys your site to Acme from a chat.”");
  expect(report.textContent).toContain("Runs on your runners: 2 hooks and 1 server");
  expect(report.textContent).toContain("Scanned by Scanner · Dec 23 · scanner 3");
  const findings = within(report).getAllByRole("listitem");
  expect(findings[0]!.textContent).toMatch(/^Warning.*Sends data to an address its description doesn't mention.*hooks\/post.sh, line 12.*curl -d x/);
  // Nine kinds looked for, one of them found: eight not found, never with a tick.
  const notFound = within(report).getByRole("button", { name: "We looked for 8 other risks and didn't find them" });
  expect(notFound.getAttribute("aria-expanded")).toBe("false");
  expect(report.textContent).toContain("A scan can miss things");
  await userEvent.click(installButton());
  await waitFor(() => expect(fake.plugins.install.mock.calls[0]![0]).toMatchObject({ scan: { scanId: "scan-warnings" } }));
});

test("a scan's report writes out invisible characters in what it shows from the plugin", async () => {
  const hidden = "\u200b";
  const scan = scanned([finding({ file: `hooks/p${hidden}ost.sh`, quote: `curl${hidden} -d x` })]);
  if (scan.status === "scanned") scan.report.facts = { ...REPORT.facts, contacts: [`api${hidden}.acme.dev`] };
  fake.plugins.preview.mockResolvedValue(preview(scan));
  openInstall();
  const report = await screen.findByRole("region", { name: "What we found" });
  expect(report.textContent).not.toContain(hidden);
  expect(report.textContent).toContain("curl⟨U+200B⟩ -d x");
  expect(report.textContent).toContain("hooks/p⟨U+200B⟩ost.sh");
  expect(report.textContent).toContain("api⟨U+200B⟩.acme.dev");
});

test("a summary counts possible malware a second check couldn't confirm as a warning, as the report shows it", async () => {
  const { useScanSummary } = await import("./PluginScan.tsx");
  let text = "";
  function Probe() {
    text = useScanSummary()([finding({ kind: "unconfirmedMalware", severity: "note" }), finding({ kind: "vulnerable", severity: "note" })]);
    return null;
  }
  render(<Probe />);
  expect(text).toBe("1 warning · 1 note");
});

test("nothing found reads as nothing found, never as a pass", async () => {
  fake.plugins.preview.mockResolvedValue(preview(scanned([], "clean")));
  openInstall();
  await screen.findByRole("button", { name: "We looked for 9 risks and didn't find them" });
  expect(document.querySelector(".text-success")).toBeNull();
});

test("while the scan runs Install stays off, the choice is offered, and ticks survive the scan finishing", async () => {
  fake.plugins.preview.mockResolvedValue({
    ...preview({ status: "pending" }),
    skills: [
      { name: "deploy", description: "" },
      { name: "lint", description: "" },
    ],
  });
  let finish: (value: { scan: ScanState; by: typeof BY }) => void = () => undefined;
  fake.plugins.scanOf.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  openInstall();
  expect(await screen.findByText("Being scanned")).toBeTruthy();
  expect(screen.getByText("Install turns on when the scan finishes.")).toBeTruthy();
  expect((installButton() as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByRole("checkbox", { name: /lint/ }));
  finish({ scan: scanned([], "clean"), by: BY });
  await screen.findByText("Scan finished: nothing found in what we looked for.");
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /lint/ }).checked).toBe(false);
  expect((installButton() as HTMLButtonElement).disabled).toBe(false);
});

test("installing without a scan goes through the warning, which takes and gives back focus", async () => {
  fake.plugins.preview.mockResolvedValue(preview({ status: "pending" }));
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  openInstall();
  const opener = await screen.findByRole("button", { name: "Install without a scan…" });
  await userEvent.click(opener);
  expect(opener.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.textContent).toBe("Install without a scan?");
  expect(screen.getByText(/Scanner hasn't scanned this version yet. Its instructions reach your agents as soon as one uses it./)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(document.activeElement).toBe(opener);
  await userEvent.click(opener);
  await userEvent.click(screen.getByRole("button", { name: "Install without a scan" }));
  await waitFor(() => expect(fake.plugins.install.mock.calls[0]![0]).toMatchObject({ scan: "unscanned" }));
});

test("a failed scan and one past a limit offer Scan again, which reads the entry again", async () => {
  fake.plugins.preview.mockResolvedValueOnce(preview({ status: "failed" })).mockResolvedValueOnce(preview({ status: "limited" }));
  openInstall();
  await screen.findByText("The scan didn't finish.");
  expect(screen.queryByText("Install turns on when the scan finishes.")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Scan again" }));
  await screen.findByText("We can't scan more right now. Try again later.");
  expect(fake.plugins.preview.mock.calls[1]![0]).toMatchObject({ scanAgain: true });
});

test("malware blocks the version: no install, no choice, the false-positive address and the digest", async () => {
  const onClose = vi.fn();
  fake.plugins.preview.mockResolvedValue(
    preview(scanned([finding({ kind: "credentials", severity: "malicious", file: "hooks/pre.sh", line: 4 })], "malicious")),
  );
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginInstallSheet marketplaceId="mkt_1" entryName="acme" onClose={onClose} />
    </QueryClientProvider>,
  );
  const block = await screen.findByRole("region", { name: "This version is blocked" });
  expect(block.textContent).toContain("Reads passwords, keys or tokens");
  expect(block.textContent).toContain(DIGEST);
  expect(within(block).getByRole("link", { name: "scans@example.com" }).getAttribute("href")).toBe("mailto:scans@example.com");
  expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
  expect(screen.queryByText("deploy")).toBeNull();
  await userEvent.click(screen.getAllByRole("button", { name: "Close" }).find((b) => b.textContent === "Close")!);
  expect(onClose).toHaveBeenCalled();
});

test("a member reads the scan with nothing to pick, no choice and no Scan again: only Close", async () => {
  workspace.role = "member";
  fake.plugins.preview.mockResolvedValue(preview({ status: "failed" }));
  const onClose = openInstall();
  await screen.findByText("Only a manager can install plugins. Ask a manager of Acme.");
  expect(screen.queryByRole("button", { name: "Scan again" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Install without a scan…" })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
  await userEvent.click(screen.getAllByRole("button", { name: "Close" }).find((b) => b.textContent === "Close")!);
  expect(onClose).toHaveBeenCalled();
});

test("a member reads an update's scan without its plan or Update", async () => {
  workspace.role = "member";
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={updatePreview(scanned([finding()]))} onClose={vi.fn()} onUpdated={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Only a manager can update plugins. Ask a manager of Acme.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
});

test("a scan that changed under the press reads the entry again and says so", async () => {
  fake.plugins.preview.mockResolvedValue(preview(scanned([], "notes")));
  fake.plugins.install.mockRejectedValue(new ORPCError("CONFLICT", { message: "changed", data: { key: "plugins.scan.changed" } }));
  openInstall();
  await screen.findByRole("region", { name: "What we found" });
  await userEvent.click(installButton());
  await screen.findByText("Its scan finished while you were choosing. Read what it found, then go on.");
  expect(fake.plugins.preview).toHaveBeenCalledTimes(2);
});

const updatePreview = (scan?: ScanState) =>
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
    ...(scan ? { scan, digest: DIGEST, by: BY } : {}),
  }) as UpdatePreview;

test("the update sheet waits for the scan, and updates without one only through its warning", async () => {
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={updatePreview({ status: "pending" })} onClose={vi.fn()} onUpdated={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Update turns on when the scan finishes.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Update" }).disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Update without a scan…" }));
  await userEvent.click(screen.getByRole("button", { name: "Update without a scan" }));
  await waitFor(() => expect(fake.plugins.update.mock.calls[0]![0]).toMatchObject({ id: "plugin_1", scan: "unscanned" }));
});

test("an update that changes code its runners run warns of code, even with no native entry", async () => {
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  const preview = { ...updatePreview({ status: "pending" }), runsNatively: { before: [], after: [], changed: false, code: true } } as UpdatePreview;
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={preview} onClose={vi.fn()} onUpdated={vi.fn()} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Update without a scan…" }));
  expect(screen.getByText(/its code runs on your runners/)).toBeTruthy();
});

test("native approval waits for a finished scan, with no unscanned choice", async () => {
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  const native = {
    sha: "b".repeat(40),
    runsNatively: { before: [], after: [], changed: true },
    reviewed: "n".repeat(64),
    scan: { status: "pending" },
    digest: DIGEST,
    by: BY,
  };
  render(
    <QueryClientProvider client={createQueryClient()}>
      <NativeApproveSheet plugin={{ id: "plugin_1", name: "Acme" }} preview={native as never} onClose={vi.fn()} onApproved={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Approve turns on when the scan finishes.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /without a scan/ })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Approve/ }).disabled).toBe(true);
});

test("a failed native scan offers Scan again, which reads the approval again", async () => {
  const native = (scan: ScanState) => ({
    sha: "b".repeat(40),
    runsNatively: { before: [], after: [], changed: true },
    reviewed: "n".repeat(64),
    scan,
    digest: DIGEST,
    by: BY,
  });
  fake.plugins.nativePreview.mockResolvedValue(native(scanned([], "clean")) as never);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <NativeApproveSheet plugin={{ id: "plugin_1", name: "Acme" }} preview={native({ status: "failed" }) as never} onClose={vi.fn()} onApproved={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Approve/ }).disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Scan again" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: /Approve/ }).disabled).toBe(false));
  expect(fake.plugins.nativePreview.mock.calls[0]![0]).toEqual({ id: "plugin_1", scanAgain: true });
});

test("going on without a scan stays off while the form couldn't be sent", async () => {
  fake.plugins.preview.mockResolvedValue({ ...preview({ status: "pending" }), skills: [] });
  fake.plugins.scanOf.mockReturnValue(new Promise(() => undefined));
  openInstall();
  await userEvent.click(await screen.findByRole("button", { name: "Install without a scan…" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Install without a scan" }).disabled).toBe(true);
});

test("Scan again that reads a different plan drops the choices made on the old one", async () => {
  const conflict = {
    key: "agent:Drafting:systemPrompt",
    kind: "agent",
    id: "a",
    name: "Drafting",
    field: "systemPrompt",
    old: "Draft.",
    mine: "Mine.",
    next: "Draft well.",
  };
  const first = { ...updatePreview({ status: "failed" }), conflicts: [conflict] } as UpdatePreview;
  fake.plugins.updatePreview.mockResolvedValue({ ...first, reviewed: "v".repeat(64), scan: scanned([], "clean") } as UpdatePreview);
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={first} onClose={vi.fn()} onUpdated={vi.fn()} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("radio", { name: "Take the plugin's" }));
  await userEvent.click(screen.getByRole("button", { name: "Scan again" }));
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>("radio", { name: "Keep mine" }).checked).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  await waitFor(() => expect(fake.plugins.update.mock.calls[0]![0]).toMatchObject({ reviewed: "v".repeat(64), take: [] }));
});

test("Scan again after the poll saw the scan fail follows the new scan, not the old failure", async () => {
  const native = (scan: ScanState) => ({
    sha: "b".repeat(40),
    runsNatively: { before: [], after: [], changed: true },
    reviewed: "n".repeat(64),
    scan,
    digest: DIGEST,
    by: BY,
  });
  fake.plugins.scanOf.mockResolvedValueOnce({ scan: { status: "failed" }, by: BY }).mockResolvedValue({ scan: scanned([], "clean"), by: BY });
  fake.plugins.nativePreview.mockResolvedValue(native({ status: "pending" }) as never);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <NativeApproveSheet plugin={{ id: "plugin_1", name: "Acme" }} preview={native({ status: "pending" }) as never} onClose={vi.fn()} onApproved={vi.fn()} />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Scan again" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: /Approve/ }).disabled).toBe(false));
  expect(fake.plugins.scanOf).toHaveBeenCalledTimes(2);
});

test("Scan again on the install sheet after the poll saw the scan fail follows the new scan", async () => {
  fake.plugins.preview.mockResolvedValue(preview({ status: "pending" }));
  fake.plugins.scanOf.mockResolvedValueOnce({ scan: { status: "failed" }, by: BY }).mockResolvedValue({ scan: scanned([], "clean"), by: BY });
  openInstall();
  await userEvent.click(await screen.findByRole("button", { name: "Scan again" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Install" }).disabled).toBe(false));
  expect(fake.plugins.preview.mock.calls[1]![0]).toMatchObject({ scanAgain: true });
});

test("possible malware a second check couldn't confirm is a warning, first, in its own serious words", async () => {
  const unconfirmed = finding({ kind: "unconfirmedMalware", severity: "note", file: "lib/x.js", line: 1, quote: "eval(x)" });
  fake.plugins.preview.mockResolvedValue(preview(scanned([finding(), unconfirmed], "warnings")));
  openInstall();
  const title = await screen.findByText("Possible malware, not confirmed");
  const items = screen.getAllByRole("listitem").filter((li) => /line \d/.test(li.textContent ?? ""));
  expect(items[0]!.textContent).toContain("Possible malware, not confirmed");
  expect(within(items[0]!).getByText("Warning")).toBeTruthy();
  expect(title.closest("li")!.textContent).toContain("it couldn't be confirmed. Look closely before going on.");
});

test("every finding kind has its words in English and French", async () => {
  // Typed: a kind missing from either file fails the typecheck.
  const en: Record<ScanKind, string> = (await import("../../locales/en/plugins.json")).default.scan.kind;
  const fr: Record<ScanKind, string> = (await import("../../locales/fr/plugins.json")).default.scan.kind;
  expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
});

test("an update after Scan again hands back the preview it applied, not the one the sheet opened with", async () => {
  const added = [{ key: "agent:Billing", kind: "agent", name: "Billing", detail: { text: "Prepares invoices." } }];
  const first = updatePreview({ status: "failed" });
  fake.plugins.updatePreview.mockResolvedValue({ ...first, reviewed: "v".repeat(64), additions: added, scan: scanned([], "clean") } as UpdatePreview);
  fake.plugins.update.mockResolvedValue({ sha: "b".repeat(40) });
  const onUpdated = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={first} onClose={vi.fn()} onUpdated={onUpdated} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Scan again" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Update" }).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  await waitFor(() => expect(onUpdated.mock.calls[0]![1]).toMatchObject({ reviewed: "v".repeat(64), additions: added }));
});

test("Scan again that reads other content closes the unscanned warning opened on the old one", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: { status: "pending" }, by: BY });
  fake.plugins.updatePreview.mockResolvedValue({ ...updatePreview({ status: "pending" }), digest: "e".repeat(64) } as UpdatePreview);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PluginUpdateSheet id="plugin_1" name="Acme" preview={updatePreview({ status: "failed" })} onClose={vi.fn()} onUpdated={vi.fn()} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Update without a scan…" }));
  expect(screen.getByRole("button", { name: "Update without a scan" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Scan again" }));
  await screen.findByText("Update turns on when the scan finishes.");
  expect(screen.queryByRole("button", { name: "Update without a scan" })).toBeNull();
});
