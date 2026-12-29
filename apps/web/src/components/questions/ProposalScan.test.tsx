// @vitest-environment jsdom
import type { QuestionPayload } from "@dispand/runner-protocol";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ScanState } from "@dispand/domain";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "Acme", role: "owner", permissions: permissionsAt("owner") },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { QuestionForm } = await import("./QuestionForm.tsx");
type ProposalView = import("./ProposalItems.tsx").ProposalView;

const DIGEST = "d".repeat(64);
const BY = { name: "Scanner", contact: "scans@example.com" };
const REPORT = { facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] }, lookedFor: [], notChecked: [], partial: false };
const scanned = (verdict: "clean" | "malicious"): ScanState => ({
  status: "scanned",
  scanId: `scan-${verdict}`,
  verdict,
  scanner: 1,
  scannedAt: "2026-12-23T10:00:00.000Z",
  report: {
    ...REPORT,
    findings: verdict === "malicious" ? [{ kind: "credentials", severity: "malicious", file: "hooks/pre.sh", line: 4, quote: "cat ~/.aws/credentials" }] : [],
  },
});
const input = {
  marketplaceId: "mkt_1",
  entryName: "acme",
  reviewed: "r".repeat(64),
  skills: ["deploy"],
  setup: { primitives: ["Sites"], agents: [], triggers: [] },
};
const payload: QuestionPayload = { kind: "permission", toolName: "request_approval", input: { proposal: "prop_1" }, canAlwaysAllow: false };
const proposal = (shown: object): ProposalView =>
  ({
    id: "prop_1",
    status: "asked",
    from: "Lea",
    setup: "Deploys",
    names: {},
    items: [{ tool: "plugins_install", input, used: false, refs: [], shown }],
  }) as never;

beforeEach(() => {
  fake.harnesses.list.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

let client = createQueryClient();
function mount(shown: object) {
  const onAnswer = vi.fn();
  client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <QuestionForm question={{ payload, proposalId: "prop_1", proposal: proposal(shown) }} onAnswer={onAnswer} />
    </QueryClientProvider>,
  );
  return onAnswer;
}
const approve = () => screen.queryByRole<HTMLButtonElement>("button", { name: "Approve" });

test("without plugin scans the proposal's Approve is today's", async () => {
  const onAnswer = mount({});
  await userEvent.click(approve()!);
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow" });
  expect(fake.plugins.scanOf).not.toHaveBeenCalled();
});

test("Approve waits for the install's scan, and Install it myself opens the sheet with the proposal's picks", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: { status: "pending" }, by: BY });
  fake.plugins.preview.mockResolvedValue({
    runsNatively: [],
    skills: [
      { name: "deploy", description: "Deploys." },
      { name: "audit", description: "Audits." },
    ],
    mcpServers: [],
    agents: [],
    definitions: { primitives: [], agents: [], triggers: [] },
    notImported: [],
    reviewed: "r".repeat(64),
    nativeAvailable: false,
    community: false,
    scan: { status: "pending" },
    digest: DIGEST,
    by: BY,
  } as never);
  mount({ digest: DIGEST });
  expect(await screen.findByText("Approve turns on when the scan finishes.")).toBeTruthy();
  expect(approve()!.disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Install it myself…" }));
  const sheet = await screen.findByRole("dialog");
  await within(sheet).findByText("deploy");
  expect(within(sheet).getByRole<HTMLInputElement>("checkbox", { name: /deploy/ }).checked).toBe(true);
  expect(within(sheet).getByRole<HTMLInputElement>("checkbox", { name: /audit/ }).checked).toBe(false);
  expect(within(sheet).getByRole("button", { name: "Install without a scan…" })).toBeTruthy();
  // The scan finishing meanwhile leaves the sheet open, and Approve on.
  fake.plugins.scanOf.mockResolvedValue({ scan: scanned("clean"), by: BY });
  await client.invalidateQueries();
  // The open dialog hides the page behind it from role queries.
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve", hidden: true }).disabled).toBe(false));
  expect(screen.getByRole("dialog")).toBe(sheet);
});

test("a finished clean scan lets Approve through", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: scanned("clean"), by: BY });
  const onAnswer = mount({ digest: DIGEST });
  await waitFor(() => expect(approve()!.disabled).toBe(false));
  await userEvent.click(approve()!);
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow" });
});

test("a proposal made while plugin scans were on lets Approve through once they are off", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: null, by: null });
  mount({ digest: DIGEST });
  await waitFor(() => expect(approve()!.disabled).toBe(false));
  expect(screen.queryByText(/when the scan finishes/)).toBeNull();
});

test("malware leaves the block's words in place of Approve: only Deny", async () => {
  fake.plugins.scanOf.mockResolvedValue({ scan: scanned("malicious"), by: BY });
  mount({ digest: DIGEST });
  expect(await screen.findByText(/Nobody can install it, in any workspace\./, { selector: "p.text-danger" })).toBeTruthy();
  expect(approve()).toBeNull();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
});
