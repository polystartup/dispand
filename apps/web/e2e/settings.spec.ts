import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { axeViolations } from "./axe.ts";
import { hydrated } from "./hydrated.ts";
import { accountMenu, openApp, openWorkspacePage } from "./session.ts";

// Tests run in order against the same app and owner, and this file starts nothing another spec's fixtures make (Stem, an agent named Writer).
test.describe.configure({ mode: "serial" });

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

test("an owner revokes an invitation, then hands off a fresh link and sees the recipient join", async ({ page, browser }) => {
  await openApp(page);
  await openWorkspacePage(page, "People");
  await expect(page.getByRole("heading", { name: "People", exact: true })).toBeVisible();
  // The workspace's directory comes first; the organization's members list Ada again below it.
  const person = page.getByRole("main").getByRole("listitem").filter({ hasText: "ada@example.com" }).first();
  await expect(person).toContainText("Organization owner");
  await expect(person.getByRole("button")).toHaveCount(0);
  await page.getByRole("button", { name: "Invite person" }).click();
  const dialog = page.getByRole("dialog");
  const scopes = await page.request.post("/api/rpc/workspace/managed", { headers: { "x-csrf-token": "orpc" }, data: {} });
  expect(scopes.ok()).toBe(true);
  const [{ workspaceName, organizationName }] = (await scopes.json()).json;
  await expect(dialog).toContainText(`${workspaceName} in ${organizationName}`);
  await dialog.getByLabel("Email address").fill("teammate@example.com");
  // A dialog never outgrows the screen: it scrolls instead, so a long text can't push its buttons out of reach.
  await page.setViewportSize({ width: 1280, height: 240 });
  expect((await dialog.boundingBox())!.height).toBeLessThanOrEqual(240);
  await page.setViewportSize({ width: 1280, height: 720 });
  await test.info().attach("invite-person", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByLabel("Invitation link")).toHaveValue(new RegExp(`^${test.info().project.use.baseURL}/invitation#[a-zA-Z0-9_-]{43}$`));
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Revoke invitation for teammate@example.com" }).click();
  await expect(page.getByText("Invitation revoked.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Revoke invitation for teammate@example.com" })).toHaveCount(0);

  await page.getByRole("button", { name: "Invite person" }).click();
  await dialog.getByLabel("Email address").fill("teammate@example.com");
  await dialog.getByRole("button", { name: "Create link" }).click();
  const link = await dialog.getByLabel("Invitation link").inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();

  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const recipient = await guest.newPage();
    await recipient.goto(link);
    await recipient.getByRole("button", { name: "Create an account" }).click();
    await recipient.getByLabel("Email").fill("teammate@example.com");
    await recipient.getByRole("button", { name: "Review invitation" }).click();
    await recipient.getByLabel("Name").fill("Invited teammate");
    await recipient.getByLabel("Password").fill("a-new-teammate-password");
    await recipient.getByRole("button", { name: "Create account and accept" }).click();
    await expect(recipient.getByText("Invitation accepted")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Role for Invited teammate" })).toHaveValue("member", { timeout: 15_000 });
  } finally {
    await guest.close();
  }
});

test("a runner pairs, a harness goes online and an agent is created", async ({ page }) => {
  await openApp(page);

  await page.goto("/settings/harnesses");
  await page.getByRole("button", { name: "New harness" }).click();

  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: /^CLI/ }).click();
  await sheet.getByLabel("Name").fill("Claude on Workstation");
  await sheet.getByLabel("Runner").click();
  await page.getByRole("option", { name: "Add a runner…" }).click();

  // This server is on plain HTTP: the sheet says what a runner needs first (its steps: AddRunner.test.tsx).
  await expect(sheet.getByRole("heading", { name: "First, put Dispand on HTTPS" })).toBeVisible();
  await expect(sheet.getByLabel("Pair command", { exact: true })).toHaveCount(0);

  // The machine asks; a manager approves it on the page its link opens, in another tab, typed in any case.
  const { code, secret } = await FakeRunner.request(page, "workstation.lan");
  expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const approval = await page.context().newPage();
  await approval.goto(`/pair?code=${code.toLowerCase()}`);
  await expect(approval.getByText("workstation.lan")).toBeVisible();
  await expect(approval.getByText("The name and system are what the machine says about itself.")).toBeVisible();
  await approval.getByLabel("Runner name").fill("Workstation");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(approval.getByText("Approved. The runner is connecting…")).toBeVisible();
  runner = await FakeRunner.collect(page, secret);
  await expect(approval.getByText("Workstation is online.")).toBeVisible({ timeout: 15_000 });
  await approval.close();

  // The sheet notices the runner (polling every 2 s) and goes back to the form with it selected.
  await expect(sheet.getByLabel("Runner", { exact: true })).toContainText("Workstation", { timeout: 15_000 });
  await sheet.getByLabel("CLI", { exact: true }).click();
  await page.getByRole("option", { name: "Codex" }).click();
  await expect(sheet.getByRole("button", { name: "Create harness" })).toBeDisabled();
  await sheet.getByLabel("CLI", { exact: true }).click();
  await page.getByRole("option", { name: "Claude Code" }).click();
  await sheet.getByRole("button", { name: /^Default model/ }).click();
  await page.getByRole("button", { name: "Medium", exact: true }).click();
  await page.screenshot({ path: test.info().outputPath("harness-settings-picker.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await sheet.getByRole("button", { name: "Create harness" }).click();

  const row = page.getByRole("button", { name: /Claude on Workstation/ });
  await expect(row).toContainText("Claude Code 2.1.248 on Workstation");
  await expect(row).toContainText("Online");

  await page.getByRole("link", { name: "Create an agent" }).click();
  await expect(page).toHaveURL(/\/settings\/agents\/new\?harness=harness_/);
  await hydrated(page);
  // Not "Writer": that is the agent `writer()` makes, and a spec picking it must find one.
  await page.getByLabel("Name").fill("Note taker");
  await expect(page.getByRole("button", { name: /^Model Claude on Workstation ·/ })).toBeVisible();
  await page.getByLabel("System prompt").fill("You take short, clear notes.");
  await page.getByRole("button", { name: "Create agent" }).click();
  // A new agent goes back to the list, which offers the next step.
  await expect(page).toHaveURL(/\/settings\/agents\?saved=true$/);
  await expect(page.getByRole("link", { name: "Configure a manual workflow" })).toBeVisible();

  await page.getByRole("link", { name: /Note taker/ }).click();
  await expect(page.getByLabel("System prompt")).toHaveValue("You take short, clear notes.");
  // Saving an edit shows the banner in room kept for it: the form doesn't move.
  // At the narrowest supported width, where the banner wraps. In page coordinates: clicking
  // Save may scroll the page.
  await page.setViewportSize({ width: 360, height: 740 });
  const top = () => page.getByLabel("Name").evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
  const before = await top();
  const save = page.getByRole("button", { name: "Save" });
  await save.click();
  await expect(page.getByText("Agent saved.")).toBeVisible();
  expect(await top()).toBe(before);
  // The banner is at the top of a long form: the outcome is also beside the button the person pressed, in view.
  const saved = save.locator("xpath=..").getByText("Saved", { exact: true });
  await expect(saved).toBeVisible();
  await expect(saved).toBeInViewport();
  // Starting Stem on a first launch is custom-setup.spec.ts's: here it may already run (`stem()`).
});

test("a harness used by an agent cannot be deleted; the status follows the runner", async ({ page }) => {
  await openApp(page);

  await page.goto("/settings/harnesses");
  const row = page.getByRole("button", { name: /Claude on Workstation/ });
  await row.click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("An agent uses this harness");
  await page.keyboard.press("Escape");

  runner?.close();
  await expect(row).toContainText("Offline", { timeout: 15_000 });
});

test("the Runners tab adds, renames and deletes runners, and keeps a runner a harness uses", async ({ page }) => {
  await openApp(page);

  await page.goto("/settings/harnesses");
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Runners" }).click();
  await expect(page).toHaveURL(/\/settings\/harnesses\/runners$/);
  await expect(page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Runners" })).toHaveAttribute("aria-current", "page");
  const menu = await accountMenu(page);
  await expect(menu.getByRole("menuitem", { name: "Harnesses", exact: true })).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");

  // Workstation still runs the harness: deleting it is refused, after a confirmation.
  // From its start: the harnesses' list, shown until this page is, has "Claude on Workstation".
  await page.getByRole("button", { name: /^Workstation/ }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Delete" }).click();
  await sheet.getByRole("button", { name: "Delete runner" }).click();
  await expect(sheet.getByRole("alert")).toContainText("A harness uses this runner. Delete or move the harness first.");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Add runner" }).click();
  await expect(sheet.getByRole("heading", { name: "First, put Dispand on HTTPS" })).toBeVisible();
  const laptop = await FakeRunner.pair(page, "Laptop", {});
  try {
    // The sheet closes once the runner is online.
    await expect(sheet).toBeHidden({ timeout: 15_000 });
    const row = page.getByRole("button", { name: /Laptop/ });
    await expect(row).toContainText("No CLIs detected");
    await expect(row).toContainText("Online", { timeout: 15_000 });

    await row.click();
    await sheet.getByRole("button", { name: "Refresh CLIs" }).click();
    const outdated = await laptop.waitFor("clis.request");
    laptop.reply({ type: "clis.replied", requestId: outdated.requestId, clis: { claude: "2.1.0" } });
    await expect(sheet.getByRole("status").filter({ hasText: /^Claude Code 2\.1\.0 \(too old: needs 2\.1\.\d+ or later\)$/ })).toBeVisible();
    await sheet.screenshot({ path: test.info().outputPath("outdated-runner.png") });
    await sheet.getByRole("button", { name: "Refresh CLIs" }).click();
    const request = await laptop.waitFor("clis.request");
    laptop.reply({ type: "clis.replied", requestId: request.requestId, clis: { claude: "2.1.248" } });
    // The CLI's own status line; the sheet also shows Claude Code's subscription card now.
    await expect(sheet.getByRole("status").filter({ hasText: /^Claude Code 2\.1\.248$/ })).toBeVisible();
    await sheet.screenshot({ path: test.info().outputPath("refreshed-runner.png") });
    await sheet.getByLabel("Runner name").fill("Spare");
    await sheet.getByRole("button", { name: "Save" }).click();
    await expect(sheet).toBeHidden();
    await page.getByRole("button", { name: /Spare/ }).click();
    await sheet.getByRole("button", { name: "Delete" }).click();
    await sheet.getByRole("button", { name: "Delete runner" }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole("button", { name: /Spare/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Workstation/ })).toBeVisible();
  } finally {
    laptop.close();
  }
});

test("a cloud harness lists its provider's models, and its key is never shown again", async ({ page }) => {
  const key = "sk-e2e-0123456789abcdef";
  // A stand-in OpenAI-compatible server: it lists one model for the right key.
  const stub = createServer((req, res) => {
    const ok = req.url === "/v1/models" && req.headers.authorization === `Bearer ${key}`;
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { data: [{ id: "local-model" }] } : { error: `bad key ${req.headers.authorization}` }));
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address() as AddressInfo;
  try {
    await openApp(page);
    await page.goto("/settings/harnesses");
    await page.getByRole("button", { name: "New harness" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: /^Cloud/ }).click();
    await sheet.getByLabel("Provider").click();
    await page.getByRole("option", { name: "OpenAI-compatible" }).click();
    await sheet.getByLabel("Base URL").fill(`http://127.0.0.1:${port}/v1`);
    await sheet.getByLabel("API key (optional)").fill(key);
    // Next asks the server for its catalog, with the key not saved yet.
    await sheet.getByRole("button", { name: "Next" }).click();
    await sheet.getByLabel("Name").fill("Local LLM");
    await sheet.getByRole("button", { name: /^Default model/ }).click();
    await page.getByRole("button", { name: "local-model", exact: true }).click();
    await page.keyboard.press("Escape");
    await sheet.getByRole("button", { name: "Create harness" }).click();

    const row = page.getByRole("button", { name: /Local LLM/ });
    await expect(row).toContainText("OpenAI-compatible · local-model");
    await page.reload();
    await expect(page.getByRole("button", { name: /Local LLM/ })).toBeVisible();
    expect(await page.content()).not.toContain(key);
    await page.getByRole("button", { name: /Local LLM/ }).click();
    const keyField = page.getByRole("dialog").getByLabel("API key (optional)");
    await expect(keyField).toHaveValue("");
    await expect(keyField).toHaveAttribute("placeholder", "Set: leave empty to keep");
  } finally {
    stub.close();
  }
});

test("a Codex harness shows its runner's Codex version and sign-in, and only Codex's permission modes", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/harnesses");
  await page.getByRole("button", { name: "New harness" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: /^CLI/ }).click();
  await sheet.getByLabel("Name").fill("Codex on Workstation");
  await sheet.getByLabel("CLI", { exact: true }).click();
  await page.getByRole("option", { name: "Codex" }).click();
  await sheet.getByLabel("Runner").click();
  await page.getByRole("option", { name: "Add a runner…" }).click();
  await expect(sheet.getByRole("heading", { name: "First, put Dispand on HTTPS" })).toBeVisible();
  const workstation = await FakeRunner.pair(page, "Workstation", { claude: "2.1.248", codex: { version: "0.166.0", signedIn: false } });
  try {
    await expect(sheet.getByLabel("Runner", { exact: true })).toContainText("Workstation", { timeout: 15_000 });
    await expect(sheet).toContainText("Codex 0.166.0. Not signed in: run `codex login` on Workstation", { timeout: 15_000 });

    await sheet.getByLabel("Permissions").click();
    await expect(page.getByRole("option")).toHaveText(["Ask before acting", "Bypass permissions"]);
    await page.keyboard.press("Escape");
    await sheet.getByRole("button", { name: "Create harness" }).click();

    const row = page.getByRole("button", { name: /Codex on Workstation/ });
    await expect(row).toContainText("Codex 0.166.0 on Workstation · Ask before acting");
    await row.click();
    await sheet.getByRole("button", { name: "Delete" }).click();
    await expect(row).toHaveCount(0);
  } finally {
    workstation.close();
  }
});

test("the organization's owner sets its data retention under People, kept after a reload", async ({ page }) => {
  await openApp(page);
  await openWorkspacePage(page, "People");
  const section = page.getByRole("region", { name: "Data retention" });
  await expect(section).toBeVisible();
  await expect(section.getByLabel("Permanently delete users and their data")).toHaveValue("90");
  await expect(section.getByLabel("Prune audit records older than")).toHaveValue("730");
  const content = "Remove run transcripts, row change values and polled items older than";
  await expect(section.getByLabel(content)).toHaveValue("90");
  await section.getByLabel("Prune audit records older than").fill("365");
  await section.getByLabel(content).fill("30");
  const saved = page.waitForResponse((res) => res.url().includes("/api/rpc/organization/setRetention") && res.ok());
  await section.getByRole("button", { name: "Save" }).click();
  await saved;
  await page.reload();
  await expect(page.getByRole("region", { name: "Data retention" }).getByLabel("Prune audit records older than")).toHaveValue("365");
  await expect(page.getByRole("region", { name: "Data retention" }).getByLabel(content)).toHaveValue("30");
  const shown = page.getByRole("region", { name: "Data retention" });
  await shown.screenshot({ path: test.info().outputPath("data-retention-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await shown.screenshot({ path: test.info().outputPath("data-retention-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
});

test("the organization's owner deletes a teammate, finds them under Deleted people with their purge date, and restores them", async ({ page }) => {
  await openApp(page);
  await openWorkspacePage(page, "People");
  await page.getByRole("button", { name: "Delete Invited teammate from the organization" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Invited teammate?" });
  await expect(dialog).toContainText("after 90 days");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Invited teammate deleted.")).toBeVisible();
  const deleted = page.getByRole("region", { name: "Deleted people" });
  const row = deleted.getByRole("listitem").filter({ hasText: "Invited teammate" });
  await expect(row).toContainText("teammate@example.com");
  await expect(row).toContainText("Deleted for good on");
  await deleted.screenshot({ path: test.info().outputPath("deleted-people-light.png"), animations: "disabled" });
  await deleted.getByRole("button", { name: "Restore Invited teammate" }).click();
  await expect(page.getByText("Invited teammate restored.")).toBeVisible();
  await expect(deleted.getByText("No deleted people.")).toBeVisible();
  // Restored with no workspace role: found under Organization members, and given one there.
  const members = page.getByRole("region", { name: "Organization members" });
  const teammate = members.getByRole("listitem").filter({ hasText: "teammate@example.com" }).first();
  await expect(teammate).toContainText("No role in any workspace yet.");
  await members.screenshot({ path: test.info().outputPath("organization-members-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await members.screenshot({ path: test.info().outputPath("organization-members-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await teammate.getByRole("button", { name: "Add to workspace: Invited teammate" }).click();
  await expect(page.getByText(/Invited teammate added to/)).toBeVisible();
  await expect(teammate).toContainText("Workspace member");
});

test("a manager creates a workspace team with two people, edits it and deletes it", async ({ page }) => {
  await openApp(page);
  await openWorkspacePage(page, "People");
  const teams = page.getByRole("region", { name: "Teams" });
  await expect(teams.getByText("No teams yet.")).toBeVisible();
  await teams.getByRole("button", { name: "New team" }).click();
  const dialog = page.getByRole("dialog", { name: "New team" });
  await expect(dialog.getByRole("textbox", { name: "Name" })).toBeFocused();
  await dialog.getByRole("textbox", { name: "Name" }).fill("Care");
  await dialog.getByRole("textbox", { name: "Description" }).fill("Answers the people who write to us.");
  const people = dialog.getByRole("group", { name: "People" });
  await people.getByRole("checkbox", { name: /teammate@example\.com/ }).check();
  await people.getByRole("checkbox").filter({ hasNotText: "teammate@example.com" }).first().check();
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect(teams.getByRole("status")).toHaveText("Team Care created.");
  const row = teams.getByRole("row", { name: /Care/ });
  await expect(row).toBeFocused();
  await expect(row).toContainText("Invited teammate");
  await expect(page.getByRole("listitem").filter({ hasText: "teammate@example.com" }).first()).toContainText("Care");

  expect(await axeViolations(page, 'section[aria-labelledby="teams-title"]')).toEqual([]);
  await teams.screenshot({ path: test.info().outputPath("teams-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await axeViolations(page, 'section[aria-labelledby="teams-title"]')).toEqual([]);
  await teams.screenshot({ path: test.info().outputPath("teams-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await teams.screenshot({ path: test.info().outputPath("teams-phone.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 720 });

  await teams.getByRole("button", { name: "Actions for Care" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: "Edit Care" });
  await edit
    .getByRole("group", { name: "People" })
    .getByRole("checkbox", { name: /teammate@example\.com/ })
    .uncheck();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(teams.getByRole("status")).toHaveText("Team Care saved.");
  await expect(teams.getByRole("button", { name: "Actions for Care" })).toBeFocused();
  await expect(row).not.toContainText("Invited teammate");

  await teams.getByRole("button", { name: "Actions for Care" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete the team Care?" });
  await expect(confirm).toContainText("Its 1 person stays in the workspace.");
  await confirm.getByRole("button", { name: "Delete team" }).click();
  await expect(teams.getByRole("status")).toHaveText("Team Care deleted.");
  await expect(teams.getByText("No teams yet.")).toBeVisible();
});
