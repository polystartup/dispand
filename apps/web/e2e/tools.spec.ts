import { expect, test, type Page, type Locator } from "@playwright/test";
import { startFakeMcp, type FakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc, writer } from "./fixtures.ts";
import { openApp } from "./session.ts";

async function shots(page: Page, name: string, focus?: Locator) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.setViewportSize({ width: 360, height: 780 });
  await focus?.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-dark.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-light.png`), animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 720 });
}

let server: FakeMcp | undefined;
test.afterAll(() => server?.close());

test("adding a tool with a header lists its actions, and the header shows as set after reload", async ({ page }) => {
  // A local fake MCP server: the e2e app runs in development, which may call loopback addresses.
  server = await startFakeMcp([
    {
      name: "create_repository",
      description: "Create a GitHub repository",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Repository name" }, private: { type: "boolean" } },
        required: ["name"],
      },
    },
  ]);
  await openApp(page);
  await page.goto("/settings/tools");

  await page.getByRole("button", { name: "Add MCP server" }).click();
  await page.getByLabel("Name").fill("GitHub");
  await page.getByLabel("URL").fill(server.url);
  await page.getByRole("button", { name: "Add header" }).click();
  await page.getByLabel("Header name").fill("Authorization");
  await page.getByLabel("Value of Authorization").fill("Bearer e2e-s3cret");
  await page.getByRole("button", { name: "Add server" }).click();

  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Actions (1)" })).toBeVisible();
  await expect(sheet.getByRole("region", { name: /^Actions/ }).getByText("create_repository")).toBeVisible();
  // A poll may read it only if the server says it is read-only: it does not, so it is offered unticked.
  await expect(sheet.getByRole("region", { name: "What polls may read" }).getByRole("checkbox", { name: /create_repository/ })).not.toBeChecked();
  await expect(sheet.getByText("Repository name")).toBeVisible();
  expect(server.requests.length).toBeGreaterThan(0);
  expect(server.requests.every((h) => h.authorization === "Bearer e2e-s3cret")).toBe(true);
  await shots(page, "tools-sheet");

  await page.reload();
  await expect(page.getByRole("button", { name: /^GitHub/ })).toContainText("1 action");
  await shots(page, "tools-list");
  await page.getByRole("button", { name: /^GitHub/ }).click();
  const value = page.getByLabel("Value of authorization");
  await expect(value).toHaveValue("");
  await expect(value).toHaveAttribute("placeholder", "Set: leave empty to keep");
  await expect(page.locator("body")).not.toContainText("e2e-s3cret");

  // Refreshing lists again with the stored header.
  const before = server.requests.length;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => server!.requests.length).toBeGreaterThan(before);
  expect(server.requests.every((h) => h.authorization === "Bearer e2e-s3cret")).toBe(true);

  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("button", { name: /^GitHub/ })).toHaveCount(0);
});

test("the catalog searches its entries, shows a runner snippet without a key, and asks for an HTTP entry's settings", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/tools");
  await page.getByRole("button", { name: "Browse catalog" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("button", { name: /^GitHub/ })).toBeVisible();
  await shots(page, "catalog-list");

  await sheet.getByLabel("Search the catalog").fill("BRAVE");
  await expect(sheet.getByRole("button", { name: /^GitHub/ })).toHaveCount(0);
  await sheet.getByRole("button", { name: /^Brave Search/ }).click();
  const snippet = sheet.getByLabel("Runner config for Brave Search");
  await expect(snippet).toContainText('"BRAVE_API_KEY": "<your key>"');
  await expect(snippet).toContainText("@brave/brave-search-mcp-server");
  await shots(page, "catalog-runner");

  await sheet.getByRole("button", { name: "All tools" }).click();
  await sheet.getByLabel("Search the catalog").fill("");
  await sheet.getByRole("button", { name: /^GitHub/ }).click();
  await expect(sheet.getByLabel("Personal access token")).toHaveAttribute("type", "password");
  await expect(sheet.getByLabel("Name")).toHaveValue("GitHub");
  await shots(page, "catalog-install");
  // Installing would call GitHub itself: the install path is covered by the domain tests with a fake connector.

  // The mail entries: the runner ones listed as they are, Google's and IMAP behind one Mail card.
  await sheet.getByRole("button", { name: "All tools" }).click();
  await sheet.getByLabel("Search the catalog").fill("mail");
  await expect(sheet.getByRole("button", { name: /^Microsoft 365 mail/ })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /^Gmail\s*Search/ })).toHaveCount(0);
  await sheet.getByRole("button", { name: /^Gmail \(on a runner\)/ }).click();
  await expect(sheet.getByLabel("Runner config for Gmail (on a runner)")).toContainText("@artymclabin/gmail-mcp@1.2.3");
  await expect(sheet.getByText("docs/services/gmail.md")).toBeVisible();
  await sheet.getByRole("button", { name: "All tools" }).click();
  await sheet.getByRole("button", { name: /^Mail\s*Gmail/ }).click();
  await expect(sheet.getByText("Agents in this workspace can read the mailbox you connect and save drafts in it.", { exact: false })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /^Microsoft/ })).toBeVisible();
  await shots(page, "mail-chooser");
  await sheet.getByRole("button", { name: /^Google/ }).click();
  await expect(sheet.getByText(/It signs in with OAuth/)).toContainText("gmail.readonly and gmail.compose only");
  await shots(page, "catalog-gmail");

  // Another provider: the servers Dispand knows for the domain, or the ones to enter.
  await sheet.getByRole("button", { name: "All tools" }).click();
  await sheet.getByRole("button", { name: /^Mail\s*Gmail/ }).click();
  // By keyboard: the rows are buttons in order, and the form's fields follow one another.
  await sheet.getByRole("button", { name: /^Google/ }).focus();
  await page.keyboard.press("Tab");
  await expect(sheet.getByRole("button", { name: /^Microsoft/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(sheet.getByRole("button", { name: /^Other provider/ })).toBeFocused();
  await shots(page, "mail-keyboard");
  await page.keyboard.press("Enter");
  await sheet.getByLabel("Email address").focus();
  await page.keyboard.type("sam@icloud.com");
  await page.keyboard.press("Tab");
  await expect(sheet.getByLabel("App password")).toBeFocused();
  await expect(sheet.getByText("Servers for icloud.com: imap.mail.me.com and smtp.mail.me.com.")).toBeVisible();
  await sheet.getByLabel("App password").fill("abcd-efgh-ijkl-mnop");
  await shots(page, "mail-other");
  await sheet.getByRole("button", { name: "Change" }).click();
  await expect(sheet.getByLabel("Incoming mail (IMAP) server")).toHaveValue("imap.mail.me.com");
  await sheet.getByLabel("Email address").fill("sam@outlook.com");
  await expect(sheet.getByText(/(don't|doesn't) accept passwords from other apps/)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Sign in with Microsoft" })).toBeVisible();
  await expect(sheet.getByLabel("App password")).toHaveCount(0);
  await shots(page, "mail-outlook");
  // A server that doesn't exist (`.invalid`): nothing real is ever called.
  await sheet.getByLabel("Email address").fill("sam@example-firm.invalid");
  await expect(sheet.getByText("We couldn't find the settings for example-firm.invalid.", { exact: false })).toBeVisible();
  // The password and servers entered for another domain are gone.
  await expect(sheet.getByLabel("Incoming mail (IMAP) server")).toHaveValue("");
  await expect(sheet.getByLabel("App password")).toHaveValue("");
  await sheet.getByLabel("App password").fill("abcd-efgh-ijkl-mnop");
  await sheet.getByLabel("Incoming mail (IMAP) server").fill("mail.example-firm.invalid");
  await sheet.getByLabel("Outgoing mail (SMTP) server").fill("mail.example-firm.invalid");
  await sheet.getByRole("button", { name: "Connect" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("Couldn't reach mail.example-firm.invalid.");
  await shots(page, "mail-unknown", sheet.getByRole("alert"));
  // Nothing half made: the refused mailbox isn't a tool.
  await expect.poll(async () => (await rpc<{ name: string }[]>(page, "tools/list")).map((t) => t.name)).not.toContain("sam@example-firm.invalid");
});

/** Calls an API procedure as the signed-in owner (setup that has no screen worth driving). */
test("an agent gets a skill with its tool locked, and another tool; neither tool can be deleted meanwhile", async ({ page }) => {
  server ??= await startFakeMcp([{ name: "append_note" }]);
  await openApp(page);
  const notes = await rpc<{ id: string }>(page, "tools/create", { name: "Notes", url: server.url, transport: "streamable-http", headers: {} });
  const search = await rpc<{ id: string }>(page, "tools/create", { name: "Search", url: server.url, transport: "streamable-http", headers: {} });
  const { packageId } = await rpc<{ packageId: string }>(page, "skills/create", {
    name: "take-notes",
    description: "Use when the run should leave notes.",
    instructions: "Append a note with append_note.",
    requiredToolIds: [notes.id],
  });

  await writer(page);
  await page.goto("/settings/agents");
  await page.getByRole("link", { name: /^Writer / }).click();
  await page.getByRole("checkbox", { name: /take-notes/ }).check();
  const tools = page.getByRole("region", { name: "Tools" });
  await expect(tools.getByRole("listitem").filter({ hasText: "Notes" })).toContainText("from skill take-notes");
  await expect(tools.getByRole("button", { name: "Remove Notes" })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Add a tool" }).click();
  await page.getByRole("option", { name: "Search" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Agent saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: /take-notes/ })).toBeChecked();
  await expect(tools.getByRole("listitem")).toHaveText([/Notes.*from skill take-notes/, /Search/]);
  await shots(page, "agent-skills-tools");

  // The tool the agent chose: its action asks before use until the owner says otherwise, and that is kept.
  const chosen = tools.getByRole("listitem").filter({ hasText: "Search" });
  await chosen.getByText("1 action, 1 asks before use").click();
  // Whatever the one action the shared fake server lists is called.
  const ask = chosen.getByRole("switch", { name: /^Ask before Search / });
  await expect(ask).toBeChecked();
  await ask.click();
  await expect(chosen.getByText("1 action, 0 ask before use")).toBeVisible();
  await page.reload();
  await chosen.getByText("1 action, 0 ask before use").click();
  await expect(ask).not.toBeChecked();
  const enable = chosen.getByRole("checkbox", { name: /^Enable Search / });
  await enable.click();
  await expect(enable).not.toBeChecked();
  await expect(chosen.getByText("1 action, 0 ask before use, 1 off")).toBeVisible();
  await page.reload();
  await chosen.getByText("1 action, 0 ask before use, 1 off").click();
  await expect(enable).not.toBeChecked();
  await expect(ask).toHaveCount(0);
  await shots(page, "agent-action-off");
  await enable.click();
  await expect(enable).toBeChecked();
  await expect(ask).toBeChecked();
  await expect(chosen.getByText("1 action, 1 asks before use")).toBeVisible();
  await page.reload();
  await chosen.getByText("1 action, 1 asks before use").click();
  await expect(enable).toBeChecked();
  await expect(ask).toBeChecked();
  await shots(page, "agent-action-ask");

  await page.goto("/settings/tools");
  await page.getByRole("button", { name: /^Notes/ }).click();
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("The skill “take-notes” requires this tool");
  await page.keyboard.press("Escape");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Search/ })
    .click();
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("The agent “Writer” uses this tool");
  await page.keyboard.press("Escape");

  // Back as it was for the specs that follow.
  await page.goto("/settings/agents");
  await page.getByRole("link", { name: /^Writer / }).click();
  await page.getByRole("checkbox", { name: /take-notes/ }).uncheck();
  await page.getByRole("button", { name: "Remove Search" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Agent saved.")).toBeVisible();
  await rpc(page, "skills/delete", { packageId });
  await rpc(page, "tools/delete", { id: notes.id });
  await rpc(page, "tools/delete", { id: search.id });
});

test("a catalog runner entry becomes a runner tool once a runner reports it; its actions come through the runner", async ({ page }) => {
  await openApp(page);
  const runner = await FakeRunner.pair(page, "Toolbox", { claude: "2.1.248" }, ["brave-search"]);
  const runnerId = runner.runnerId;
  try {
    await page.goto("/settings/tools");
    await page.getByRole("button", { name: "Browse catalog" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: /^Brave Search/ }).click();
    await sheet.getByRole("button", { name: "Pick the runner" }).click();
    await expect(sheet.getByLabel("Name")).toHaveValue("Brave Search");
    await sheet.getByRole("combobox", { name: "Runner" }).click();
    await page.getByRole("option", { name: "Toolbox" }).click();
    await expect(sheet.getByRole("combobox", { name: "MCP server" })).toHaveText("brave-search");
    await shots(page, "runner-tool-add");

    await sheet.getByRole("button", { name: "Add tool" }).click();
    const discover = await runner.waitFor("tool.discover");
    expect(discover.tool).toBe("brave-search");
    runner.reply({
      type: "tool.discovered",
      requestId: discover.requestId,
      actions: [
        { name: "brave_web_search", description: "Searches the web with Brave", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
      ],
    });
    // Once its query returns, "What polls may read" lists the action too.
    await expect(sheet.getByRole("region", { name: /^Actions/ }).getByText("brave_web_search")).toBeVisible();
    await shots(page, "runner-tool-actions");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /^Brave Search/ })).toContainText("Runner · brave-search · 1 action");
  } finally {
    runner.close();
    const tools = await rpc<{ id: string; kind: string }[]>(page, "tools/list");
    for (const t of tools.filter((t) => t.kind === "runner")) await rpc(page, "tools/delete", { id: t.id });
    await rpc(page, "runners/revoke", { runnerId });
  }
});

test("workspace action availability survives reload and preserves an agent's saved Ask", async ({ page }) => {
  server ??= await startFakeMcp([{ name: "append_note" }]);
  await openApp(page);
  const search = await rpc<{ id: string }>(page, "tools/create", { name: "Search", url: server.url, transport: "streamable-http", headers: {} });
  const agent = await rpc<{ id: string }>(page, "agents/create", {
    name: "Workspace checker",
    harnessId: (await writer(page)).harnessId,
    systemPrompt: "",
    toolIds: [search.id],
    toolPermissions: [{ toolId: search.id, unasked: [] }],
  });
  const chosen = page.getByRole("region", { name: "Tools" }).getByRole("listitem").filter({ hasText: "Search" });
  const ask = chosen.getByRole("switch", { name: /^Ask before Search / });
  // The global checkbox persists and hides the action from the agent.
  await page.goto("/settings/tools");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Search/ })
    .click();
  const globalEnable = page.getByRole("checkbox", { name: /^Enable Search .* workspace-wide$/ });
  await globalEnable.click();
  await expect(globalEnable).not.toBeChecked();
  await page.reload();
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Search/ })
    .click();
  await expect(globalEnable).not.toBeChecked();
  await shots(page, "workspace-action-off", globalEnable);
  await page.goto("/settings/agents");
  await page.getByRole("link", { name: /Workspace checker/ }).click();
  await expect(chosen).toContainText("No actions listed.");
  await expect(chosen.getByRole("checkbox", { name: /^Enable Search / })).toHaveCount(0);
  await page.goto("/settings/tools");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Search/ })
    .click();
  await globalEnable.click();
  await expect(globalEnable).toBeChecked();
  await page.goto("/settings/agents");
  await page.getByRole("link", { name: /Workspace checker/ }).click();
  await chosen.getByText("1 action, 1 asks before use").click();
  await expect(ask).toBeChecked();

  await rpc(page, "agents/delete", { id: agent.id });
  await rpc(page, "tools/delete", { id: search.id });
});

test("a limit set on an action of an agent's tool is kept", async ({ page }) => {
  const bank = await startFakeMcp([
    { name: "pay", inputSchema: { type: "object", properties: { amount: { type: "number", description: "In euros." }, to: { type: "string" } } } },
  ]);
  await openApp(page);
  const tool = await rpc<{ id: string }>(page, "tools/create", { name: "Bank", url: bank.url, transport: "streamable-http", headers: {} });
  const agent = await rpc<{ id: string }>(page, "agents/create", {
    name: "Payer",
    harnessId: (await writer(page)).harnessId,
    systemPrompt: "",
    toolIds: [tool.id],
  });
  try {
    await page.goto(`/settings/agents/${agent.id}`);
    const chosen = page.getByRole("region", { name: "Tools" }).getByRole("listitem").filter({ hasText: "Bank" });
    await chosen.getByText("1 action, 1 asks before use").click();
    await chosen.getByText("Limits", { exact: true }).click();
    const run = chosen.getByRole("group", { name: "Run without asking when…" });
    await run.getByRole("button", { name: /^Add/ }).click();
    await run.getByRole("combobox", { name: /^Argument/ }).click();
    await page.getByRole("option", { name: /^amount/ }).click();
    await run.getByRole("spinbutton").fill("50");
    await chosen.getByRole("button", { name: "Save limits" }).click();
    await expect(chosen.getByText("1 limit", { exact: true })).toBeVisible();
    await page.reload();
    await chosen.getByText("1 action, 1 asks before use").click();
    await chosen.getByText("1 limit", { exact: true }).click();
    await expect(run.getByRole("spinbutton")).toHaveValue("50");
    await shots(page, "agent-action-limits");
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
    await rpc(page, "tools/delete", { id: tool.id });
    await bank.close();
  }
});
