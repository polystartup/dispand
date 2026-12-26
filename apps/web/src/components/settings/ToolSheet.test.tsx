// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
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
  auth: "oauth",
  oauthStatus: "authorize",
  enteredClientId: null,
  providedClient: false,
  actions: [],
  disabled: [],
  actionsError: null,
  actionsLeftOut: [],
  refreshedAt: null,
  catalogId: null,
  runnerId: null,
  runnerTool: null,
  plugin: null,
  createdAt: new Date(),
} as unknown as NonNullable<Tool>;

/** The sheet on `shown`; null: adding a tool. */
function sheet(shown: NonNullable<Tool> | null = tool, onSaved: (t: NonNullable<Tool>) => void = () => {}) {
  fake.tools.pollable.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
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
