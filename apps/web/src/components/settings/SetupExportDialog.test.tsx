// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { generatedPlugin } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "Northwind", role: workspace.role } }),
}));
const { SetupExportButton } = await import("./SetupExportDialog.tsx");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  workspace.role = "manager";
});

type Result = Awaited<ReturnType<typeof fake.plugins.exportSetup>>;
const agent = (name: string, systemPrompt = "Answer clients.") => ({
  name,
  description: "Takes the first calls.",
  systemPrompt,
  tables: ["Clients"],
  tools: [],
  consults: [],
  consultMode: "auto",
  escalateMode: "auto",
  preferAgents: false,
  communitySkills: [],
});
const items = (picked: Record<string, boolean> = {}) => [
  { id: "t1", kind: "table" as const, name: "Clients", picked: picked.t1 ?? true },
  { id: "a1", kind: "agent" as const, name: "Intake", picked: picked.a1 ?? true },
];
const result = (more: Partial<Result> = {}): Result =>
  ({
    items: items(),
    draft: { business: "Acme Law", tables: [], tools: [], agents: [agent("Intake")], triggers: [], workflows: [], pages: [] },
    leftBehind: [{ kind: "signIns", names: ["Mail", "Calendar"] }],
    flags: [],
    problems: [],
    limits: [],
    ...more,
  }) as never;

async function open(role = "manager") {
  workspace.role = role;
  fake.plugins.list.mockResolvedValue([generatedPlugin({ name: "Generated: Acme Law" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <SetupExportButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  if (role === "member") return user;
  await user.click(screen.getByRole("button", { name: "Export setup" }));
  await screen.findByRole("dialog", { name: "Export setup" });
  return user;
}

test("a member has no button", async () => {
  await open("member");
  expect(screen.queryByRole("button", { name: "Export setup" })).toBeNull();
});

test("the business name is prefilled from the generated plugin, else the workspace's name; the groups, texts and what stays behind show", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result());
  await open();
  expect(screen.getByLabelText("Business name")).toHaveProperty("value", "Acme Law");
  const tables = await screen.findByRole("group", { name: "Tables" });
  expect(within(tables).getByRole("checkbox", { name: "Clients" })).toHaveProperty("checked", true);
  expect(screen.getByRole("group", { name: "Agents" })).toBeTruthy();
  expect(screen.getByLabelText("Intake: system prompt")).toHaveProperty("value", "Answer clients.");
  expect(screen.getByText("Sign-ins and keys: Mail, Calendar")).toBeTruthy();
  cleanup();
  fake.plugins.list.mockResolvedValue([]);
  workspace.role = "owner";
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SetupExportButton />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Export setup" }));
  await waitFor(() => expect(screen.getByLabelText("Business name")).toHaveProperty("value", "Northwind"));
});

test("what stays behind says what to do in the other workspace, and what goes says its triggers arrive off", async () => {
  fake.plugins.exportSetup.mockResolvedValue(
    result({
      leftBehind: [
        { kind: "signIns", names: ["Mail"] },
        { kind: "urlTools", names: ["Case law", "Rates"] },
        { kind: "rowRefs", names: ["One client"] },
      ],
    }),
  );
  await open();
  const line = async (label: string) => (await screen.findByText(label)).closest("li")!.textContent;
  expect(await line("Tools added by URL: Case law, Rates")).toContain("Add them again in the other workspace, with their own address and key.");
  expect(await line("Triggers and workflows on a chosen row: One client")).toContain("Choose the rows again there; these triggers arrive off.");
  expect(await line("Sign-ins and keys: Mail")).toBe("Sign-ins and keys: Mail");
  expect(screen.getByRole("heading", { name: "What goes" }).parentElement!.textContent).toContain(
    "Triggers that start by themselves arrive off: turn each on once you’ve tried it.",
  );
});

test("a tool's address that looks like it holds a key is shown with its warning", async () => {
  const { draft } = result();
  const tools = [{ name: "Case law", url: "https://case-law.example/s/a1B2c3D4e5F6g7H8", transport: "streamable-http" as const }];
  fake.plugins.exportSetup.mockResolvedValue(result({ draft: { ...draft, tools }, flags: [{ path: "tools.0.url" }] }));
  await open();
  const field = await screen.findByLabelText("Case law: address");
  expect(field.closest("[data-flagged]")?.textContent).toContain("Looks like a key: anyone with this file can read it.");
});

test("unticking an item reads again with the ids still picked, and shows the problem under its item", async () => {
  fake.plugins.exportSetup.mockResolvedValueOnce(result());
  const user = await open();
  fake.plugins.exportSetup.mockResolvedValue(
    result({ items: items({ t1: false }), problems: [{ path: "agents.0.tables.0", problem: "“Clients” isn't one of the draft's tables" }] }),
  );
  await user.click(await screen.findByRole("checkbox", { name: "Clients" }));
  await waitFor(() => expect(fake.plugins.exportSetup).toHaveBeenLastCalledWith({ business: "Acme Law", pick: ["a1"] }, expect.anything()));
  await waitFor(() => expect(screen.getByText("“Clients” isn't one of the draft's tables")).toBeTruthy());
  expect(screen.getByRole("button", { name: "Download" })).toHaveProperty("disabled", true);
});

test("a text that looks like a key is highlighted with its warning", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result({ flags: [{ path: "agents.0.systemPrompt" }] }));
  await open();
  const field = await screen.findByLabelText("Intake: system prompt");
  expect(field.closest("[data-flagged]")?.textContent).toContain("Looks like a key: anyone with this file can read it.");
  expect(screen.getByLabelText("Intake: description").closest("[data-flagged]")).toBeNull();
});

test("a setup too large for one file says so and cannot be downloaded", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result({ limits: ["items"] }));
  await open();
  expect(await screen.findByText("Too large for one file: untick some items and export the rest separately.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Download" })).toHaveProperty("disabled", true);
});

test("Download asks with download: true and saves the draft as indented JSON under the business name made safe", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result());
  const blobs: Blob[] = [];
  URL.createObjectURL = vi.fn((blob: Blob) => (blobs.push(blob), "blob:setup"));
  URL.revokeObjectURL = vi.fn();
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download);
  });
  const user = await open();
  const field = screen.getByLabelText("Business name");
  await user.clear(field);
  await user.type(field, "Acme/Law: EU");
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toHaveProperty("disabled", false));
  await user.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(names).toEqual(["Acme_Law_ EU.dispand-setup.json"]));
  expect(fake.plugins.exportSetup).toHaveBeenLastCalledWith({ business: "Acme/Law: EU", download: true });
  expect(await blobs[0]!.text()).toBe(JSON.stringify(result().draft, null, 2));
  expect((await screen.findByRole("status")).textContent).toBe("Setup exported. Paste it to Stem in the other workspace, or give it to your assistant.");
});
