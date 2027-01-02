// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ToolCatalog } = await import("./ToolCatalog.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
type Entry = Awaited<ReturnType<typeof fake.tools.catalog>>[number];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const http = (id: string, name: string, description: string, group: "mail" | "web" = "mail") => ({
  id,
  group,
  name,
  description,
  kind: "http" as const,
  url: "https://example.com/mcp",
  transport: "streamable-http" as const,
  headers: [],
  settings: [],
  actions: [],
  unasked: [],
});
const gmail = http("gmail", "Gmail", "Mail through Google's hosted server");
const imap = http("imap", "Mail (IMAP)", "Search and read a mailbox by IMAP");
const firecrawl = http("firecrawl", "Firecrawl", "Scrape the web", "web");
const microsoft = http("microsoft-mail", "Microsoft mail", "Outlook.com and Microsoft 365");

function mount(entries: ReturnType<typeof http>[] = [gmail, imap, firecrawl]) {
  fake.tools.catalog.mockImplementation(async ({ query } = {}) =>
    entries.filter((e) => !query || `${e.name} ${e.description}`.toLowerCase().includes(query.toLowerCase())),
  );
  const onInstalled = vi.fn();
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient()}>
        <ToolCatalog onClose={() => {}} onInstalled={onInstalled} onPickRunner={() => {}} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { onInstalled, user: userEvent.setup() };
}

test("the mail entries are under one Mail card, which a search for them or for mail keeps", async () => {
  const { user } = mount();
  expect(await screen.findByRole("button", { name: /^Firecrawl/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Mail\s*Gmail/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Gmail/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Mail \(IMAP\)/ })).toBeNull();

  const search = screen.getByRole("textbox", { name: "Search the catalog" });
  await user.type(search, "hosted");
  // The search's own results, not the moment it loads: the Mail card is there for its Gmail match.
  expect(await screen.findByRole("button", { name: /^Mail\s*Gmail/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Firecrawl/ })).toBeNull();
  await user.clear(search);
  await user.type(search, "scrape");
  expect(await screen.findByRole("button", { name: /^Firecrawl/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Mail\s*Gmail/ })).toBeNull();
});

test("the chooser offers Google and another provider, and Microsoft only once its entry exists", async () => {
  const { user } = mount();
  await user.click(await screen.findByRole("button", { name: /^Mail\s*Gmail/ }));
  expect(screen.getByText("Connect your mail")).toBeTruthy();
  expect(screen.getByText(/Agents in this workspace can read the mailbox you connect/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Microsoft/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: /^Google/ }));
  expect(screen.getByRole("heading", { name: "Gmail" })).toBeTruthy();
  cleanup();

  const again = mount([gmail, imap, microsoft]);
  await again.user.click(await screen.findByRole("button", { name: /^Mail\s*Gmail/ }));
  expect(await screen.findByRole("button", { name: /^Microsoft/ })).toBeTruthy();
  await again.user.click(screen.getByRole("button", { name: /^Other provider/ }));
  await again.user.type(screen.getByLabelText("Email address"), "sam@outlook.com");
  await again.user.click(screen.getByRole("button", { name: "Sign in with Microsoft" }));
  expect(screen.getByRole("heading", { name: "Microsoft mail" })).toBeTruthy();
});

test("another provider: known servers, an Outlook address, a domain change that forgets what was entered, then a refused and a working connect", async () => {
  // Invented app passwords.
  const [FIRST_CODE, APP_CODE] = ["abcd-efgh", "secret-1"];
  const { user, onInstalled } = mount();
  await user.click(await screen.findByRole("button", { name: /^Mail\s*Gmail/ }));
  await user.click(screen.getByRole("button", { name: /^Other provider/ }));
  const address = screen.getByLabelText("Email address");

  await user.type(address, "sam@outlook.com");
  expect(screen.getByText(/don't accept passwords from other apps: connect them with Microsoft 365 mail, in the catalog/)).toBeTruthy();
  expect(screen.queryByLabelText("App password")).toBeNull();

  await user.clear(address);
  await user.type(address, "sam@icloud.com");
  await user.type(screen.getByLabelText("App password"), FIRST_CODE);
  expect(screen.getByText("Servers for icloud.com: imap.mail.me.com and smtp.mail.me.com.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByLabelText<HTMLInputElement>("Incoming mail (IMAP) server").value).toBe("imap.mail.me.com");

  await user.clear(address);
  await user.type(address, "sam@example-firm.invalid");
  expect(screen.getByLabelText<HTMLInputElement>("App password").value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>("Incoming mail (IMAP) server").value).toBe("");
  expect(screen.getByText(/We couldn't find the settings for example-firm.invalid/)).toBeTruthy();
  await user.type(screen.getByLabelText("App password"), APP_CODE);
  await user.type(screen.getByLabelText("Incoming mail (IMAP) server"), "mail.example-firm.invalid");
  await user.type(screen.getByLabelText("Outgoing mail (SMTP) server"), "smtp.example-firm.invalid");

  fake.tools.installFromCatalog.mockRejectedValueOnce(new ORPCError("BAD_REQUEST", { message: "Couldn't reach mail.example-firm.invalid." }));
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't reach mail.example-firm.invalid.");
  expect(fake.tools.installFromCatalog).toHaveBeenCalledWith(
    {
      catalogId: "imap",
      settings: {
        address: "sam@example-firm.invalid",
        password: APP_CODE,
        imapHost: "mail.example-firm.invalid",
        imapPort: "993",
        smtpHost: "smtp.example-firm.invalid",
        smtpPort: "587",
        user: "sam@example-firm.invalid",
      },
      // Each person's own mailbox, unless they pick Shared.
      signInMode: "private",
    },
    expect.anything(),
  );
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Private/ }).checked).toBe(true);

  const tool = { id: "tool_1" };
  fake.tools.installFromCatalog.mockResolvedValueOnce({ tool } as never);
  await user.click(screen.getByRole("radio", { name: /Shared with the workspace/ }));
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(onInstalled).toHaveBeenCalledWith(tool));
  expect(fake.tools.installFromCatalog).toHaveBeenLastCalledWith(expect.objectContaining({ signInMode: "shared" }), expect.anything());

  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByText("Connect your mail")).toBeTruthy();
});

const oauthEntry = (name: string, client: "registers" | "own" | "google" | "slack", scopes: string[]) =>
  ({
    id: name.toLowerCase(),
    group: "files",
    name,
    description: `${name} tools`,
    kind: "http",
    url: `https://mcp.${name.toLowerCase()}.example/mcp`,
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes, params: {}, client },
    actions: [],
  }) as unknown as Entry;

/** Opens the catalog on `shown` alone, then that entry's install screen; returns the paragraph that says `says`. */
async function open(shown: Entry, says: string) {
  fake.tools.catalog.mockResolvedValue([shown]);
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolCatalog onClose={() => {}} onInstalled={() => {}} onPickRunner={() => {}} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  await userEvent.setup().click(await screen.findByRole("button", { name: (n) => n.startsWith(shown.name) }));
  return (await screen.findByText((content) => content.includes(says))).textContent;
}

test.each([
  ["Vendor", "registers", "with no client to enter"],
  ["Crm", "own", "with a client you register with its vendor"],
  ["Calendar", "google", "with the Google client this install provides, if any"],
  ["Slack", "slack", "with the Slack client this install provides, if any"],
] as const)("an OAuth entry's install text says whose client %s signs in with, and the scopes it asks for", async (name, client, says) => {
  const text = await open(oauthEntry(name, client, ["https://scopes.example/auth/read"]), says);
  expect(text).toContain("The sign-in asks for read only.");
});

test("an OAuth entry that asks for no scope names none", async () => {
  const text = await open(oauthEntry("Crm", "own", []), "with a client you register with its vendor");
  expect(text).not.toContain("The sign-in asks for");
});

const list = (entries: Entry[], lang: "en" | "fr" = "en") => {
  fake.tools.catalog.mockResolvedValue(entries);
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolCatalog onClose={() => {}} onInstalled={() => {}} onPickRunner={() => {}} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
};
const real = (id: string, name: string, group: string, description: string) =>
  ({ ...oauthEntry(name, "registers", []), id, group, description }) as unknown as Entry;
const SLACK = real("slack", "Slack", "chat", "Signs in with the Slack app this install provides.");
const GMAIL = real("gmail", "Gmail", "mail", "Signs in with the Google client your install provides.");
const GITHUB = real("github", "GitHub", "code", "As the account of the token.");

test("the list groups its entries in order, each with its one-line summary and nothing about set-up", async () => {
  list([GITHUB, SLACK, GMAIL]);
  const headings = await screen.findAllByRole("heading", { level: 3 });
  expect(headings.map((h) => h.textContent)).toEqual(["Mail and calendar", "Chat and meetings", "Code"]);
  expect(screen.getByRole("region", { name: "Chat and meetings" }).textContent).toContain("Search and read conversations, and post messages.");
  expect(screen.queryByText(/Signs in with/)).toBeNull();
  expect(screen.queryByText(/over HTTP/i)).toBeNull();
});

test("the search covers summaries and group names in the person's language, and says when nothing matches", async () => {
  list([GITHUB, SLACK, GMAIL], "fr");
  const search = await screen.findByRole("textbox");
  await screen.findByText("Slack");
  const user = userEvent.setup();
  await user.type(search, "discussions");
  expect(screen.queryByText("GitHub")).toBeNull();
  expect(screen.getByText("Slack")).toBeTruthy();
  await user.clear(search);
  await user.type(search, "courrier");
  // Gmail's summary matches: the Mail card that leads to it stays.
  expect(screen.getByRole("button", { name: /^Mail\s*Gmail/ })).toBeTruthy();
  expect(screen.queryByText("Slack")).toBeNull();
  await user.clear(search);
  await user.type(search, "zzz");
  expect(screen.getByText(/Aucun outil ne correspond/)).toBeTruthy();
});

test("the install sheet keeps the whole description and says how the tool runs", async () => {
  list([SLACK]);
  await userEvent.setup().click(await screen.findByRole("button", { name: /^Slack/ }));
  expect(await screen.findByText("Signs in with the Slack app this install provides.")).toBeTruthy();
  expect(screen.getByText("Runs on the vendor's server, over HTTP.")).toBeTruthy();
});

const runner = (name: string, server: { env?: readonly string[]; sandbox?: { image: string } }) =>
  ({
    id: name.toLowerCase(),
    name,
    group: "web",
    description: `${name} tool`,
    kind: "runner",
    server: { command: "x", args: [], env: [], ...server },
  }) as unknown as Entry;

test.each([
  ["Fetch", {}, "runs on your own machine."],
  ["Search", { env: ["SEARCH_KEY"] }, "with your key in place of"],
  ["Browser", { sandbox: { image: `img@sha256:${"a".repeat(64)}` } }, "runs on your own container runner under gVisor, in a container of its own."],
] as const)("a runner entry's install text says where %s runs", async (name, server, says) => {
  expect(await open(runner(name, server), says)).toContain(name);
});

test("a runner tool with its own image shows its configuration only once a container runner takes it", async () => {
  const browser = runner("Browser", { sandbox: { image: `img@sha256:${"a".repeat(64)}` } });
  fake.tools.installFromCatalog.mockResolvedValue({ runnerSnippet: '{ "browser": {} }' } as never);
  fake.runners.list.mockResolvedValue([runnerRow({ sandboxImages: false })]);
  expect(await open(browser, "No runner here takes it yet")).toContain("Harnesses › Runners");
  // The note also shows while the runners load: held once they're in.
  await waitFor(() => expect(fake.runners.list).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  expect(screen.getByText(/No runner here takes it yet/)).toBeTruthy();
  expect(screen.queryByLabelText("Runner config for Browser")).toBeNull();
  cleanup();
  fake.runners.list.mockResolvedValue([runnerRow({ sandboxImages: false }), runnerRow({ id: "runner_2", sandboxImages: true })]);
  await open(browser, "runs on your own container runner");
  expect(await screen.findByLabelText("Runner config for Browser")).toBeTruthy();
  expect(screen.getByText('{ "browser": {} }')).toBeTruthy();
  expect(screen.queryByText(/No runner here takes it yet/)).toBeNull();
});
