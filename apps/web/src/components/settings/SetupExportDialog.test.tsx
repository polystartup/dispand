// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFile } from "node:fs/promises";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { generatedPlugin } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "Northwind", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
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
    loosened: [],
    ...more,
  }) as never;

async function open(role = "manager", business = "Acme Law") {
  workspace.role = role;
  fake.plugins.list.mockResolvedValue([generatedPlugin({ name: `Generated: ${business}` })]);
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
  expect(screen.getByLabelText("Intake › system prompt")).toHaveProperty("value", "Answer clients.");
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
        { kind: "rowConditions", names: ["One client"] },
        { kind: "rowRefs", names: ["Change"] },
        { kind: "permissions", names: ["never shown"] },
        { kind: "workspaceSettings", names: ["strictPermissions"] },
      ],
      loosened: [
        { action: "send_message", tool: "Mail", was: "off", for: "agent", agent: "Billing" },
        { action: "create_draft", tool: "Mail", was: "off", for: "workspace" },
      ],
    }),
  );
  await open();
  const line = async (label: string) => (await screen.findByText(label)).closest("li")!.textContent;
  expect(await line("Tools added by URL: Case law, Rates")).toContain("Add them again in the other workspace, with their own address and key");
  expect(await line("Triggers with a condition on a chosen row: One client")).toContain("arrive off");
  expect(await line("Workflows and polls that need a chosen row: Change")).toContain("They stay behind");
  expect(screen.getByText("send_message of Mail was Off for Billing: set it again")).toBeTruthy();
  expect(screen.getByText("create_draft of Mail was Off for the whole workspace: set it again")).toBeTruthy();
  expect(screen.queryByText(/never shown/)).toBeNull();
  expect(screen.getByText("Workspace settings: Strict permissions")).toBeTruthy();
  expect(await line("Sign-ins and keys: Mail")).toBe("Sign-ins and keys: Mail");
  expect(screen.getByRole("heading", { name: "What goes" }).parentElement!.textContent).toContain(
    "Everything that starts by itself arrives off: turn each on once you’ve tried it.",
  );
});

type Schema = { type?: string; enum?: unknown[]; const?: unknown; anyOf?: Schema[]; oneOf?: Schema[]; items?: Schema; properties?: Record<string, Schema> } & {
  additionalProperties?: boolean | Schema;
};

/** Values of the schema which, together, hold a string of their own everywhere it allows one: an array has one item of each kind. */
function samples(schema: Schema, text: () => string): unknown[] {
  const kinds = schema.anyOf ?? schema.oneOf;
  if (kinds) return kinds.flatMap((k) => samples(k, text));
  if (schema.const !== undefined) return [schema.const];
  if (schema.enum) return [schema.enum[0]];
  if (schema.type === "string") return [text()];
  if (schema.type === "array") return [samples(schema.items!, text)];
  if (schema.type !== "object") return [schema.type === "boolean" ? true : 1];
  const { properties = {}, additionalProperties } = schema;
  // Free text under names of its own (a poll's arguments), at any depth.
  if (typeof additionalProperties === "object") return [{ kind: text(), id: text(), deep: [{ type: text() }] }];
  const keys = Object.keys(properties);
  const values = keys.map((key) => samples(properties[key]!, text));
  const most = Math.max(1, ...values.map((v) => v.length));
  return Array.from({ length: most }, (_, i) => Object.fromEntries(keys.map((key, k) => [key, values[k]![i % values[k]!.length]])));
}

/** What the list leaves out: an item's own name, which its box shows, wherever the draft writes it. */
const ITEM_NAMES =
  /^(business|\w+\.\d+\.(name|title))$|\.(agent|agentId|table|tableId|references|wroteIn|toolId|server|catalog)$|\.(tables|tools|powers\.\w+)\.\d+$/;

test("every text a draft can hold shows, under its item, but the names of items", async () => {
  const format = await readFile("../../plugins/dispand/skills/dispand-setup/references/draft-format.md", "utf8");
  let n = 0;
  const [draft] = samples(JSON.parse(/```json\n([\s\S]*)\n```/.exec(format)![1]!) as Schema, () => `text-${++n}-`) as [Result["draft"]];
  const strings = (value: unknown, path: string[] = []): [string, string][] =>
    typeof value === "string"
      ? [[path.join("."), value]]
      : typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([key, inner]) => strings(inner, [...path, key]))
        : [];
  const texts = strings(draft).filter(([, text]) => text.startsWith("text-"));
  // The generator reached them all: the texts of each kind of trigger, step and source.
  expect(texts.length).toBeGreaterThan(80);
  fake.plugins.exportSetup.mockResolvedValue(result({ draft }));
  await open();
  const section = (await screen.findByRole("heading", { name: "Text that goes out" })).parentElement!;
  const shown = new Set([...section.querySelectorAll("textarea, code")].map((e) => (e instanceof HTMLTextAreaElement ? e.value : e.textContent)));
  expect(texts.filter(([path, text]) => !shown.has(text) && !ITEM_NAMES.test(path))).toEqual([]);

  // A flagged text shows with its warning, whatever it is: an item's name, an id.
  cleanup();
  const flags = texts.filter(([path]) => /^(triggers\.0\.name|workflows\.0\.def\.steps\.0\.(id|name))$/.test(path));
  expect(flags).toHaveLength(3);
  fake.plugins.exportSetup.mockResolvedValue(result({ draft, flags: flags.map(([path]) => ({ path, kind: "key" as const })) }));
  await open();
  await screen.findByRole("heading", { name: "Text that goes out" });
  const warned = [...document.querySelectorAll("[data-flagged] textarea")].map((e) => (e as HTMLTextAreaElement).value);
  expect(warned.toSorted()).toEqual(flags.map(([, text]) => text).toSorted());
});

test("a text's label says where it is, and a row named in one has its own warning", async () => {
  const { draft } = result();
  const config = {
    kind: "poll" as const,
    catalog: "gmail",
    action: "search_threads",
    arguments: { query: "in:inbox", top: 25, unread: true, folder: null },
    itemsPath: "",
    idPath: "id",
    interval: 300,
  };
  const trigger = { name: "Mail in", agent: "Intake", instructions: "Read it.", concurrency: "parallel" as const, rateCap: 60, config };
  fake.plugins.exportSetup.mockResolvedValue(
    result({ draft: { ...draft, triggers: [trigger] }, flags: [{ path: "triggers.0.config.arguments.query", kind: "row" }] }),
  );
  await open();
  const field = await screen.findByLabelText("Mail in › poll › arguments › query");
  expect(field).toHaveProperty("value", "in:inbox");
  expect(field.closest("[data-flagged]")?.textContent).toContain("Names a row of this workspace");
  // Whatever goes out in the file shows, a number, a yes or no and null included.
  for (const [key, text] of [
    ["top", "25"],
    ["unread", "true"],
    ["folder", "null"],
  ])
    expect(screen.getByLabelText(`Mail in › poll › arguments › ${key}`)).toHaveProperty("value", text);
});

test("each address that goes out is an item to untick, and a problem on it shows under it, not under a catalog tool", async () => {
  const urls = [
    { id: "g1", kind: "tool" as const, name: "Gmail", picked: true },
    { id: "u1", kind: "tool" as const, name: "Intranet", picked: true, url: "https://intranet.example/mcp" },
    { id: "g2", kind: "tool" as const, name: "Firecrawl", picked: false },
  ];
  fake.plugins.exportSetup.mockResolvedValue(result({ items: [...items(), ...urls], problems: [{ path: "tools.0.name", problem: "Give it another name" }] }));
  const user = await open();
  const box = await screen.findByRole("checkbox", { name: /Intranet.*https:\/\/intranet\.example\/mcp/ });
  expect(document.getElementById(box.getAttribute("aria-describedby")!)!.textContent).toBe("Give it another name");
  expect(screen.getByRole("checkbox", { name: "Gmail" }).getAttribute("aria-describedby")).toBeNull();
  // Used by nothing that goes: it doesn't either.
  const unused = screen.getByRole("checkbox", { name: "Firecrawl" });
  expect(unused).toHaveProperty("checked", false);
  expect(document.getElementById(unused.getAttribute("aria-describedby")!)!.textContent).toBe("Stays here: nothing that goes uses it.");
  await user.click(box);
  await waitFor(() => expect(fake.plugins.exportSetup).toHaveBeenLastCalledWith({ business: "Acme Law", pick: ["t1", "a1", "g1", "g2"] }, expect.anything()));
});

test("an item added since the first read is sent with the others that are ticked", async () => {
  fake.plugins.exportSetup.mockResolvedValueOnce(result());
  const user = await open();
  const added = { id: "a2", kind: "agent" as const, name: "Later", picked: false };
  fake.plugins.exportSetup.mockResolvedValue(result({ items: [...items({ t1: false }), added] }));
  await user.click(await screen.findByRole("checkbox", { name: "Clients" }));
  expect(await screen.findByRole("checkbox", { name: "Later" })).toHaveProperty("checked", true);
  await waitFor(() => expect(fake.plugins.exportSetup).toHaveBeenLastCalledWith({ business: "Acme Law", pick: ["a1", "a2"] }, expect.anything()));
});

test("a read that fails after a tick keeps the last result, with a retry, and nothing is downloaded meanwhile", async () => {
  fake.plugins.exportSetup.mockResolvedValueOnce(result());
  const user = await open();
  fake.plugins.exportSetup.mockRejectedValueOnce(new Error("no network"));
  await user.click(await screen.findByRole("checkbox", { name: "Clients" }));
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("checkbox", { name: "Clients" })).toHaveProperty("checked", false);
  expect(screen.getByRole("checkbox", { name: "Intake" })).toHaveProperty("checked", true);
  expect(screen.getByRole("button", { name: "Download" })).toHaveProperty("disabled", true);
  fake.plugins.exportSetup.mockResolvedValue(result({ items: items({ t1: false }) }));
  await user.click(retry);
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toHaveProperty("disabled", false));
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

test("a download whose setup isn't the one on screen shows it and saves nothing; pressed again, it saves", async () => {
  fake.plugins.exportSetup.mockResolvedValueOnce(result());
  URL.createObjectURL = vi.fn(() => "blob:setup");
  URL.revokeObjectURL = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = await open();
  const download = await screen.findByRole("button", { name: "Download" });
  await waitFor(() => expect(download).toHaveProperty("disabled", false));
  fake.plugins.exportSetup.mockResolvedValue(result({ flags: [{ path: "agents.0.systemPrompt", kind: "key" }] }));
  await user.click(download);
  expect(await screen.findByText(/The setup changed since you read it/)).toBeTruthy();
  expect(screen.getByLabelText("Intake › system prompt").closest("[data-flagged]")).toBeTruthy();
  expect(click).not.toHaveBeenCalled();
  await user.click(download);
  await screen.findByRole("status");
  expect(click).toHaveBeenCalledOnce();
});

test("while the file is read, nothing on the form can change, so what is saved is what was on screen", async () => {
  fake.plugins.exportSetup.mockResolvedValueOnce(result());
  const user = await open();
  const download = await screen.findByRole("button", { name: "Download" });
  await waitFor(() => expect(download).toHaveProperty("disabled", false));
  fake.plugins.exportSetup.mockReturnValue(new Promise(() => {}) as never);
  await user.click(download);
  await waitFor(() => expect(screen.getByLabelText("Business name").matches(":disabled")).toBe(true));
  expect(screen.getByRole("checkbox", { name: "Clients" }).matches(":disabled")).toBe(true);
});

test("a long workspace name is cut to what a draft takes", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result());
  await open("manager", "N".repeat(140));
  expect(screen.getByLabelText("Business name")).toHaveProperty("value", "N".repeat(100));
  expect(screen.getByLabelText("Business name")).toHaveProperty("maxLength", 100);
  expect(fake.plugins.exportSetup).toHaveBeenCalledWith({ business: "N".repeat(100) }, expect.anything());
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
  fake.plugins.exportSetup.mockResolvedValue(result({ flags: [{ path: "agents.0.systemPrompt", kind: "key" }] }));
  await open();
  const field = await screen.findByLabelText("Intake › system prompt");
  expect(field.closest("[data-flagged]")?.textContent).toContain("Looks like a key: anyone with this file can read it.");
  expect(screen.getByLabelText("Intake › description").closest("[data-flagged]")).toBeNull();
});

test("a setup too large for one file says so and cannot be downloaded", async () => {
  fake.plugins.exportSetup.mockResolvedValue(result({ limits: ["items"] }));
  await open();
  expect(await screen.findByText("Too large for one file: untick some items. Items that use each other must go in the same file.")).toBeTruthy();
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
