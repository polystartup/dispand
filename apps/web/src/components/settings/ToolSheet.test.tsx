// @vitest-environment jsdom
import { say } from "@dispand/domain/messages/index.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { orpc } = await import("../../lib/api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { ToolSheet } = await import("./ToolSheet.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
type Tool = Parameters<typeof ToolSheet>[0]["tool"];

// jsdom has no layout: a Select's open list scrolls its option into view.
Element.prototype.scrollIntoView = () => {};
/** Picks `option` in the Select `label`, by its keyboard. */
async function pick(user: UserEvent, label: string, option: string) {
  screen.getByRole("combobox", { name: label }).focus();
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("option", { name: option }));
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const tool = {
  id: "tool_mail",
  name: "Mail",
  kind: "http",
  url: "https://mail.example.com/mcp",
  urlSet: false,
  reviewed: "as-opened",
  transport: "streamable-http",
  headerNames: [],
  signInMode: "shared",
  auth: "oauth",
  oauthStatus: "authorize",
  enteredClientId: null,
  providedClient: false,
  actions: [],
  disabled: [],
  actionsError: null,
  actionsLeftOut: [],
  // Connected before: its Connect signs in again, where a tool never connected asks whose account first.
  everConnected: true,
  serverName: "Mail",
  needsAddress: false,
  askToSignIn: null,
  // Cleared by another address, or never set by a listing that failed: it says nothing of the account.
  refreshedAt: null,
  catalogId: null,
  runnerId: null,
  runnerTool: null,
  plugin: null,
  createdAt: new Date(),
} as unknown as NonNullable<Tool>;

/** The sheet on `shown`; null: adding a tool. */
function sheet(shown: NonNullable<Tool> | null = tool, onSaved: (t: NonNullable<Tool>) => void = () => {}, others: NonNullable<Tool>[] = []) {
  fake.tools.pollable.mockResolvedValue([]);
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The tools the page listed before it opened.
  queries.setQueryData(orpc.tools.list.queryKey(), others as never);
  render(
    <QueryClientProvider client={queries}>
      <ToolSheet tool={shown ?? undefined} onClose={() => {}} onSaved={onSaved} />
    </QueryClientProvider>,
  );
}

test("the tool sheet is in French", () => {
  fake.tools.pollable.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolSheet tool={tool} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(screen.getByRole("button", { name: "Connecter" })).toBeTruthy();
});

test("the actions a listing left out are named, with why, and none when there are none", () => {
  sheet({ ...tool, actionsLeftOut: ["create_field"] });
  expect(
    screen.getByText(
      "Left out: create_field. Its schema is larger than 64 KiB, the most Dispand keeps for one action, so no agent, poll or workflow can use it.",
    ),
  ).toBeTruthy();
  cleanup();
  sheet();
  expect(screen.queryByText(/Left out/)).toBeNull();
});

test("an OAuth tool's sheet offers Connect for the saved server", () => {
  sheet();
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
});

test("an address not saved yet takes Connect away: a sign-in and its client are for the saved server only", async () => {
  sheet();
  const user = userEvent.setup();
  const url = screen.getByLabelText("URL");
  await user.clear(url);
  await user.type(url, "https://other.example.com/mcp");
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  expect(screen.getByText(/Save the new address before connecting/)).toBeTruthy();
  expect(fake.tools.authorize).not.toHaveBeenCalled();
});

test("a server that needs a client id it gave opens the client fields when Connect fails for want of one", async () => {
  fake.tools.authorize.mockRejectedValue(
    Object.assign(new Error("Saisissez l’identifiant client qu’il vous a donné"), {
      code: "BAD_REQUEST",
      data: { key: "tools.fail.needsClient", values: { host: "mail.example.com" } },
    }),
  );
  sheet();
  expect(screen.queryByLabelText("Client id")).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Saisissez/);
  expect(screen.getByLabelText("Client id")).toBeTruthy();
  expect(screen.getByLabelText("Client secret")).toBeTruthy();
});

test("a catalog tool added without its key asks for its entry's settings, and saves them sealed on the server", async () => {
  const firecrawl = { ...tool, name: "Firecrawl", auth: "none", oauthStatus: null, catalogId: "firecrawl", signIn: "needed" } as unknown as NonNullable<Tool>;
  fake.tools.catalog.mockResolvedValue([
    {
      id: "firecrawl",
      group: "web",
      kind: "http",
      name: "Firecrawl",
      description: "",
      url: "https://firecrawl.example.com/mcp",
      transport: "streamable-http",
      headers: [],
      actions: [],
      settings: [{ key: "apiKey", label: "API key", help: "Your key." }],
    },
  ]);
  fake.tools.fillSettings.mockResolvedValue({ ...firecrawl, auth: "headers", signIn: "connected", headerNames: ["authorization"] });
  const saved = vi.fn();
  sheet(firecrawl, saved);
  expect(await screen.findByText(/Needs sign-in: enter its API key/)).toBeTruthy();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API key"), "fc-1");
  await user.click(screen.getByRole("button", { name: "Save settings" }));
  expect(fake.tools.fillSettings.mock.calls[0]![0]).toEqual({ id: "tool_mail", settings: { apiKey: "fc-1" }, reviewed: "as-opened" });
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ signIn: "connected" }));
  expect(await screen.findByText(/Connected\. Enter new settings/)).toBeTruthy();
});

test("a tool of private mailboxes: a member connects their own, signed in by its server first, then may disconnect it", async () => {
  const APP_CODE = "pat-app-pass"; // invented
  workspace.role = "member";
  const mailbox = { ...tool, name: "Mail (IMAP)", url: "mail+imap:", auth: "none", oauthStatus: null, signInMode: "private", catalogId: "imap", mine: null };
  const connected = { ...mailbox, mine: { id: "signin_1", status: "connected", error: null } } as unknown as NonNullable<Tool>;
  fake.tools.connectMailbox.mockResolvedValue(connected);
  fake.tools.disconnectMine.mockResolvedValue(mailbox as unknown as NonNullable<Tool>);
  const saved = vi.fn();
  sheet(mailbox as unknown as NonNullable<Tool>, saved);
  expect(screen.getByText("Not connected")).toBeTruthy();
  // Their own: no question whose it is.
  expect(screen.queryByRole("radio", { name: /Shared with the workspace/ })).toBeNull();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email address"), "pat@gmx.net");
  await user.type(screen.getByLabelText("App password"), APP_CODE);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(fake.tools.connectMailbox.mock.calls[0]![0]).toEqual({ id: "tool_mail", settings: { address: "pat@gmx.net", password: APP_CODE } });
  expect(saved).toHaveBeenCalledWith(connected);
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(screen.queryByLabelText("App password")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Disconnect my account" }));
  expect(fake.tools.disconnectMine.mock.calls[0]![0]).toEqual({ id: "tool_mail" });
  expect(await screen.findByText("Not connected")).toBeTruthy();
});

test("workspace action controls save immediately without discarding unsaved tool fields", async () => {
  const shown = { ...tool, actions: [{ name: "send", description: "Send mail", inputSchema: {} }], disabled: [] };
  fake.tools.setActionEnabled.mockResolvedValue({ ...shown, disabled: ["send"] });
  const saved = vi.fn();
  sheet(shown, saved);
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("Name"));
  await user.type(screen.getByLabelText("Name"), "Edited mail");
  await user.click(screen.getByRole("checkbox", { name: "Enable Mail send workspace-wide" }));
  expect(fake.tools.setActionEnabled.mock.calls[0]![0]).toEqual({ toolId: tool.id, action: "send", enabled: false });
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Enable Mail send workspace-wide" }).checked).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Edited mail");
  expect(saved).not.toHaveBeenCalled();
});

test("a plugin's tool has no Delete, and a field its owner changed goes back to the plugin's value", async () => {
  fake.plugins.resetOverride.mockResolvedValue({ overridden: [] });
  sheet({ ...tool, auth: "none", oauthStatus: null, plugin: { id: "plugin_1", name: "law-firm" }, overridden: ["url"] } as unknown as NonNullable<Tool>);
  expect(screen.getByText(/It is law-firm's/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Reset URL to the plugin's" }));
  expect(fake.plugins.resetOverride.mock.calls[0]![0]).toEqual({ kind: "tool", id: "tool_mail", field: "url", reviewed: "as-opened" });
});

test("a field reset to the plugin's value changes alone: the sheet stays with what is typed, and saves it on the tool as it is then", async () => {
  const mine = {
    ...toolRow({ url: "https://mine.example.com/mcp", headerNames: ["x-old"], overridden: ["url"] }),
    plugin: { id: "plugin_1", name: "law-firm" },
  };
  const now = { ...mine, url: "https://theirs.example.com/mcp", headerNames: [], overridden: [], reviewed: "after-reset" };
  fake.tools.pollable.mockResolvedValue([]);
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToolSheet tool={mine as never} onClose={onClose} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Name"), " 2");
  await user.click(screen.getByRole("button", { name: /Add header/ }));
  await user.type(screen.getAllByLabelText(/^Header name/).at(-1)!, "x-key");
  await user.type(screen.getByLabelText("Value of x-key"), "k");
  // The page reads its tools again before the reset answers.
  fake.plugins.resetOverride.mockImplementation(async () => {
    client.setQueryData(orpc.tools.list.queryKey(), [now] as never);
    return { overridden: [] };
  });
  await user.click(screen.getByRole("button", { name: "Reset URL to the plugin's" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("URL").value).toBe(now.url));
  expect(onClose).not.toHaveBeenCalled();
  // A header saved for the other address went with it.
  expect(screen.queryByText("x-old")).toBeNull();
  fake.tools.update.mockResolvedValue(now as never);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_mail", name: "Mail 2", headers: { "x-key": "k" }, reviewed: "after-reset" });
});

test("a new value typed for a saved header stays when a reset to the plugin's address drops the saved ones", async () => {
  const mine = {
    ...toolRow({ url: "https://mine.example.com/mcp", headerNames: ["x-old", "x-unchanged"], overridden: ["url"] }),
    plugin: { id: "plugin_1", name: "law-firm" },
  };
  const now = { ...mine, url: "https://theirs.example.com/mcp", headerNames: [], overridden: [], reviewed: "after-reset" };
  fake.tools.pollable.mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToolSheet tool={mine as never} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Value of x-old"), "new-secret");
  fake.plugins.resetOverride.mockImplementation(async () => {
    client.setQueryData(orpc.tools.list.queryKey(), [now] as never);
    return { overridden: [] };
  });
  await user.click(screen.getByRole("button", { name: "Reset URL to the plugin's" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("URL").value).toBe(now.url));
  fake.tools.update.mockResolvedValue(now as never);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_mail", headers: { "x-old": "new-secret" }, reviewed: "after-reset" });
});

test("the owner's own tool keeps its Delete and says nothing of a plugin", () => {
  sheet({ ...tool, overridden: [] });
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  expect(screen.queryByText(/An update of the plugin/)).toBeNull();
});

test("saving sends only what the person changed, and a header with the tool as the sheet opened on it", async () => {
  const shown = { ...tool, auth: "headers", oauthStatus: null, headerNames: ["authorization"] } as unknown as NonNullable<Tool>;
  fake.tools.update.mockResolvedValue(shown);
  sheet(shown);
  const user = userEvent.setup();
  // Someone else may have moved the tool since it was opened: a rename says nothing of its address or sign-in.
  await user.type(screen.getByLabelText("Name"), " 2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_mail", name: "Mail 2", headers: {} });
  await user.click(screen.getByRole("button", { name: /Add header/ }));
  await user.type(screen.getAllByLabelText(/^Header name/).at(-1)!, "x-key");
  await user.type(screen.getByLabelText("Value of x-key"), "k");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[1]![0]).toEqual({
    id: "tool_mail",
    name: "Mail 2",
    headers: { "x-key": "k" },
    reviewed: "as-opened",
  });
});

test("a header removed goes with the tool as the sheet opened on it, even once Refresh has read what a colleague saved since", async () => {
  const shown: NonNullable<Tool> = { ...tool, auth: "headers", oauthStatus: null, headerNames: ["authorization"] };
  fake.tools.refresh.mockResolvedValue({ ...shown, reviewed: "a-colleague's" });
  fake.tools.update.mockRejectedValue(Object.assign(new Error("The tool changed meanwhile: open it again."), { code: "CONFLICT" }));
  sheet(shown);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await user.click(await screen.findByRole("button", { name: /Remove authorization/ }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_mail", headers: { authorization: "" }, reviewed: "as-opened" });
  expect((await screen.findByRole("alert")).textContent).toBe("The tool changed meanwhile: open it again.");
});

test("why the person's own sign-in failed shows as the tool's own does", () => {
  const error = JSON.stringify({ key: "tools.fail.signInRefused" });
  sheet({ ...tool, signInMode: "private", mine: { status: "authorize", error } });
  expect(screen.getByText("The sign-in was refused or cancelled: connect the tool again.")).toBeTruthy();
});

test("a refresh the server refuses says why", async () => {
  fake.tools.refresh.mockRejectedValue(Object.assign(new Error("Connect your account to refresh its actions."), { code: "BAD_REQUEST" }));
  sheet(tool);
  await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Connect your account to refresh its actions.");
});

test("a client id is entered for the tool as shown, and a plain Connect says nothing of it", async () => {
  fake.tools.authorize.mockRejectedValue(new Error("no"));
  sheet({ ...tool, enteredClientId: "given-id" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[0]![0]).toEqual({ id: "tool_mail" });
  await user.type(screen.getByLabelText("Client id"), "-2");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[1]![0]).toEqual({ id: "tool_mail", client: { clientId: "given-id-2" }, reviewed: "as-opened" });
});

test("a client id the server refuses can be corrected and tried again: what this page saved is no one else's change", async () => {
  const refused = (reviewed: string) => Object.assign(new Error("no"), { code: "BAD_REQUEST", data: { key: "tools.noSignIn", reviewed } });
  fake.tools.authorize.mockRejectedValueOnce(refused("with-mine")).mockRejectedValueOnce(refused("with-mine-again"));
  fake.tools.update.mockRejectedValue(new Error("no"));
  sheet();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Enter a client id" }));
  await user.type(screen.getByLabelText("Client id"), "wrong");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await user.clear(screen.getByLabelText("Client id"));
  await user.type(screen.getByLabelText("Client id"), "right");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[1]![0]).toEqual({ id: "tool_mail", client: { clientId: "right" }, reviewed: "with-mine" });
  // The address was the problem: it is saved over what this page saved too.
  await user.type(screen.getByLabelText("URL"), "/v2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toMatchObject({ reviewed: "with-mine-again" });
});

test("a connected tool whose new client can't sign in is shown as not connected any more", async () => {
  fake.tools.authorize.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "BAD_REQUEST", data: { key: "tools.noSignIn", reviewed: "with-mine" } }));
  sheet({ ...tool, oauthStatus: "connected" });
  const user = userEvent.setup();
  expect(screen.getByText("Connected.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Enter a client id" }));
  await user.type(screen.getByLabelText("Client id"), "other");
  await user.click(screen.getByRole("button", { name: "Re-authorize" }));
  expect(await screen.findByText(/Not connected yet/)).toBeTruthy();
  expect(screen.queryByText("Connected.")).toBeNull();
});

const withKey = {
  id: "firecrawl",
  kind: "http",
  name: "Firecrawl",
  description: "",
  url: "https://firecrawl.example.com/mcp",
  transport: "streamable-http",
  headers: [],
  actions: [],
  settings: [{ key: "apiKey", label: "API key", help: "Your key." }],
};

test.each([
  ["a client secret", "Client secret", { enteredClientId: "given-id" }],
  ["a catalog entry's key", "API key", { auth: "none", oauthStatus: null, catalogId: "firecrawl", signIn: "needed" }],
])("%s typed before someone else changed the tool is cleared once the tool is read again, and kept when nothing changed", async (_what, label, given) => {
  fake.tools.catalog.mockResolvedValue([withKey] as never);
  const shown = { ...tool, ...given } as unknown as NonNullable<Tool>;
  sheet(shown);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(label), "typed");
  fake.tools.refresh.mockResolvedValueOnce(shown);
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe("typed");
  fake.tools.refresh.mockResolvedValueOnce({ ...shown, reviewed: "a-colleague's" });
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe(""));
});

test("another way to sign in is sent, with no address: the server's may have changed since the sheet opened", async () => {
  const shown = { ...tool, auth: "none", oauthStatus: null } as unknown as NonNullable<Tool>;
  fake.tools.update.mockResolvedValue(shown);
  sheet(shown);
  const user = userEvent.setup();
  await pick(user, "Sign-in", "OAuth sign-in");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.tools.update.mock.calls[0]![0]).toEqual({ id: "tool_mail", headers: {}, auth: "oauth", reviewed: "as-opened" });
});

test("a tool added sends its whole form", async () => {
  fake.tools.create.mockResolvedValue(tool as never);
  sheet(null);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Name"), "Mail");
  await user.type(screen.getByLabelText("URL"), "https://mail.example.com/mcp");
  await user.click(screen.getByRole("button", { name: "Add server" }));
  expect(fake.tools.create.mock.calls[0]![0]).toEqual({
    name: "Mail",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    headers: {},
    auth: "headers",
  });
});

test.each(["FORBIDDEN", "BAD_REQUEST"])("a %s refusal of a save shows the server's reason", async (code) => {
  fake.tools.create.mockRejectedValue(Object.assign(new Error("Only a manager of this workspace can do this."), { code }));
  sheet(null);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Name"), "Mail");
  await user.type(screen.getByLabelText("URL"), "https://mail.example.com/mcp");
  await user.click(screen.getByRole("button", { name: "Add server" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Only a manager of this workspace can do this.");
});

test.each([
  ["name", "Reset Name to the plugin's", { name: "Their mail" }, "Name", "Their mail"],
  ["transport", "Reset Transport to the plugin's", { transport: "sse" }, "Transport", "SSE"],
])("a reset %s comes from the tool as it is now, and the rest of what is typed stays", async (field, button, change, label, shown) => {
  const mine = { ...toolRow({ url: "https://mine.example.com/mcp", overridden: [field] }), plugin: { id: "plugin_1", name: "law-firm" } };
  const now = { ...mine, ...change, overridden: [] };
  fake.tools.pollable.mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToolSheet tool={mine as never} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("URL"));
  await user.type(screen.getByLabelText("URL"), "https://typed.example.com/mcp");
  fake.plugins.resetOverride.mockImplementation(async () => {
    client.setQueryData(orpc.tools.list.queryKey(), [now] as never);
    return { overridden: [] };
  });
  await user.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(screen.queryByRole("button", { name: button })).toBeNull());
  const control = screen.getAllByLabelText(label).at(0)!;
  expect((control as HTMLInputElement).value || control.textContent).toContain(shown);
  expect(screen.getByLabelText<HTMLInputElement>("URL").value).toBe("https://typed.example.com/mcp");
});

test("a tool waiting for its first sign-in says the server asks for one, with the way back to headers; once connected it doesn't", async () => {
  sheet();
  expect(screen.getByText("This server asks you to sign in: select Connect below. If it takes a key instead, choose Headers.")).toBeTruthy();
  cleanup();
  sheet({ ...tool, oauthStatus: "connected" });
  expect(screen.queryByText(/This server asks you to sign in/)).toBeNull();
  expect(screen.getByText("You sign in to the server; Dispand keeps the sign-in encrypted and renews it.")).toBeTruthy();
});

const privateTool = { ...tool, signInMode: "private" as const, oauthStatus: "connected" as const, mine: null, actions: [] };
const sharedRow = (name: string, given: Record<string, unknown> = {}) =>
  ({
    ...tool,
    id: `tool_${name}`,
    name,
    signInMode: "shared",
    oauthStatus: "connected",
    connectedByMe: false,
    ...given,
  }) as unknown as NonNullable<Tool>;

test("a manager's client form stays on a tool of private accounts, with what changing it does; a member has none", () => {
  const each = { ...privateTool, enteredClientId: "given-id", oauthStatus: "authorize" as const };
  sheet(each);
  expect(screen.getByLabelText<HTMLInputElement>("Client id").value).toBe("given-id");
  expect(screen.getByText(/Changing the client ends everyone.s sign-in\./)).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Your account" })).toBeTruthy();
  cleanup();
  workspace.role = "member";
  sheet(each);
  expect(screen.queryByLabelText("Client id")).toBeNull();
  expect(screen.getByRole("heading", { name: "Your account" })).toBeTruthy();
});

test("a manager's Refresh on a tool of private accounts asks first, and keeping the list calls nothing", async () => {
  const user = userEvent.setup();
  sheet(privateTool);
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByRole("heading", { name: "Refresh the actions with your account?" })).toBeTruthy();
  expect(screen.getByText(/Everyone in the workspace will see their names and descriptions\./)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Keep the current list" }));
  expect(fake.tools.refresh).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh" })));
});

test("a manager who confirms refreshes with their account", async () => {
  const user = userEvent.setup();
  fake.tools.refresh.mockResolvedValue(privateTool);
  sheet(privateTool);
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await user.click(screen.getByRole("button", { name: "Refresh with my account" }));
  expect(fake.tools.refresh.mock.calls[0]?.[0]).toEqual({ id: "tool_mail" });
});

test("a member's Refresh on a tool of private accounts asks nothing and says their account works", async () => {
  workspace.role = "member";
  fake.tools.refresh.mockResolvedValue(privateTool);
  sheet(privateTool);
  await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));
  expect(fake.tools.refresh).toHaveBeenCalled();
  expect(await screen.findByText("Your account works.")).toBeTruthy();
});

test("the sheet lists the shared accounts by name with their status in words, then Your account", async () => {
  sheet(sharedRow("Mail", { catalogId: "gmail" }), undefined, [
    sharedRow("support@", { catalogId: "gmail" }),
    sharedRow("sales@", { catalogId: "gmail", oauthStatus: "reauthorize" }),
    { ...privateTool, catalogId: "gmail" } as never,
  ]);
  expect(screen.getByText("support@")).toBeTruthy();
  const list = screen.getByRole("list", { name: "Accounts" });
  expect(within(list).getByText("sales@").parentElement!.textContent).toContain("Sign-in stopped working");
  expect(screen.getByRole("heading", { name: "Your account" })).toBeTruthy();
});

test("Connect asks Private or shared?, preselecting private for mail, and a shared account asks its name", async () => {
  const user = userEvent.setup();
  fake.tools.connect.mockResolvedValue({ toolId: "tool_x", url: "about:blank" });
  sheet(sharedRow("Gmail", { catalogId: "gmail", oauthStatus: "connected" }));
  await user.click(screen.getByRole("button", { name: "Connect an account" }));
  const dialog = screen.getByRole("dialog", { name: "Connect Gmail" });
  const group = within(dialog).getByRole("group", { name: "Private or shared?" });
  const priv = within(group).getByRole<HTMLInputElement>("radio", { name: /Private: only for your own work/ });
  expect(priv.checked).toBe(true);
  expect(priv.getAttribute("aria-describedby")).toBeTruthy();
  expect(within(dialog).queryByLabelText("Name of this account")).toBeNull();
  await user.click(within(group).getByRole("radio", { name: /Shared with the workspace/ }));
  await user.type(within(dialog).getByLabelText("Name of this account"), "support@");
  await user.click(within(dialog).getByRole("button", { name: "Connect" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_Gmail", account: "shared", name: "support@" });
});

test("another kind of tool starts on shared, and private connects with no name", async () => {
  const user = userEvent.setup();
  fake.tools.connect.mockResolvedValue({ toolId: "tool_x", url: "about:blank" });
  sheet(sharedRow("Wiki", { oauthStatus: "connected" }));
  await user.click(screen.getByRole("button", { name: "Connect an account" }));
  const dialog = screen.getByRole("dialog", { name: "Connect Wiki" });
  expect(within(dialog).getByRole<HTMLInputElement>("radio", { name: /Shared with the workspace/ }).checked).toBe(true);
  await user.click(within(dialog).getByRole("radio", { name: /Private: only/ }));
  await user.click(within(dialog).getByRole("button", { name: "Connect" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_Wiki", account: "private" });
});

test("a refused sign-in says why inside the dialog", async () => {
  const user = userEvent.setup();
  fake.tools.connect.mockRejectedValue(Object.assign(new Error("Ask Ana or a manager to reconnect it."), { code: "FORBIDDEN" }));
  sheet(sharedRow("Gmail", { catalogId: "gmail", oauthStatus: "connected" }));
  await user.click(screen.getByRole("button", { name: "Connect an account" }));
  const dialog = screen.getByRole("dialog", { name: "Connect Gmail" });
  await user.click(within(dialog).getByRole("button", { name: "Connect" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Ask Ana or a manager to reconnect it.");
});

test("a never connected shared tool's Connect asks first; a disconnected one signs in again, after the sentence about sharing", async () => {
  const user = userEvent.setup();
  fake.tools.authorize.mockResolvedValue({ url: "about:blank" });
  sheet(sharedRow("Gmail", { catalogId: "gmail", oauthStatus: "authorize", everConnected: false }));
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(screen.getByRole("group", { name: "Private or shared?" })).toBeTruthy();
  cleanup();
  sheet(sharedRow("support@", { oauthStatus: "authorize" }));
  expect(screen.getByText(/It becomes a shared account\. Every agent given it reads it/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[0]![0]).toEqual({ id: "tool_support@" });
});

test("somebody else's disconnected shared account says whom to ask in place of its sign-in", () => {
  workspace.role = "member";
  sheet(sharedRow("support@", { oauthStatus: "authorize", askToSignIn: say("tools.askToReconnect", { name: "Ana" }) }));
  expect(screen.getByText("Ask Ana or a manager to reconnect it.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Enter a client id" })).toBeNull();
  expect(screen.queryByText(/It becomes a shared account/)).toBeNull();
});

const fresh = sharedRow("Gmail", { catalogId: "gmail", oauthStatus: "authorize", everConnected: false });
const typeClient = async (user: UserEvent, id: string) => {
  await user.click(screen.getByRole("button", { name: "Enter a client id" }));
  await user.type(screen.getByLabelText("Client id"), id);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  return screen.getByRole("dialog", { name: "Connect Gmail" });
};

test("a client typed for a tool never connected waits for Private or shared?, and goes with a private account too", async () => {
  const user = userEvent.setup();
  fake.tools.connect.mockResolvedValue({ toolId: "tool_x", url: "about:blank" });
  sheet(fresh);
  const dialog = await typeClient(user, "given-id");
  expect(fake.tools.authorize).not.toHaveBeenCalled();
  expect(within(dialog).getByRole<HTMLInputElement>("radio", { name: /Private: only/ }).checked).toBe(true);
  await user.click(within(dialog).getByRole("button", { name: "Connect" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_Gmail", account: "private", client: { clientId: "given-id" }, reviewed: "as-opened" });
  expect(fake.tools.authorize).not.toHaveBeenCalled();
});

test("a tool never connected gets the shared account itself under its name, and another name makes another", async () => {
  const user = userEvent.setup();
  fake.tools.authorize.mockResolvedValue({ url: "about:blank" });
  fake.tools.connect.mockResolvedValue({ toolId: "tool_x", url: "about:blank" });
  sheet(fresh);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await user.click(screen.getByRole("radio", { name: /Shared with the workspace/ }));
  const name = screen.getByLabelText<HTMLInputElement>("Name of this account");
  expect(name.value).toBe("Gmail");
  await user.click(within(screen.getByRole("dialog", { name: "Connect Gmail" })).getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[0]![0]).toEqual({ id: "tool_Gmail" });
  expect(fake.tools.connect).not.toHaveBeenCalled();
  await user.type(name, " 2");
  await user.click(within(screen.getByRole("dialog", { name: "Connect Gmail" })).getByRole("button", { name: "Connect" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_Gmail", account: "shared", name: "Gmail 2" });
});

test("a client saved by a sign-in that couldn't start is tried again from the dialog with the page's own write", async () => {
  const user = userEvent.setup();
  fake.tools.connect.mockRejectedValue(Object.assign(new Error("no"), { code: "BAD_REQUEST", data: { key: "tools.noSignIn", reviewed: "with-mine" } }));
  sheet(fresh);
  const dialog = await typeClient(user, "wrong");
  for (const reviewed of ["as-opened", "with-mine"]) {
    await user.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("no");
    expect(fake.tools.connect.mock.lastCall![0]).toMatchObject({ client: { clientId: "wrong" }, reviewed });
  }
});

test("a shared account's sheet says who may use it; one of private accounts, each person's own sign-in, says nothing", async () => {
  fake.access.get.mockResolvedValue({
    version: "v1",
    name: "Mail",
    owner: { userId: "u_ana", name: "Ana" },
    ownerHidden: false,
    access: "workspace",
    settings: ["workspace"],
    gives: "view",
    fromPlugin: false,
    grants: [],
    manage: true,
    you: "u_ana",
    workspace: "W",
  });
  sheet();
  expect(await screen.findByText("Who has access: Workspace")).toBeTruthy();
  expect(fake.access.get).toHaveBeenCalledWith({ kind: "account", id: tool.id });
  cleanup();
  fake.access.get.mockClear();
  sheet({ ...tool, signInMode: "private" });
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  expect(screen.queryByText(/Who has access/)).toBeNull();
  expect(fake.access.get).not.toHaveBeenCalled();
});
