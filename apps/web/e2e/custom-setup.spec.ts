import { openWorkspacePage } from "./session.ts";
import { expect as baseExpect, test } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// Own app and database (see playwright.config.ts): first launch needs a fresh install.
// Each page is compiled by the dev server on its first visit, which takes seconds on a busy
// machine, and every page here is a first visit: waits get more than the default 5 s.
const expect = baseExpect.configure({ timeout: 20_000 });

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

test("first launch: setup, Stem's page adds a harness and Stem starts on it, then the app opens on a conversation with it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await hydrated(page);
  await expect(page.getByRole("button", { name: "Create account" })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(page.getByRole("button", { name: "Create account" })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel("Name").fill("Ada");
  await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();

  // The first page is Stem's: no harness yet, so it says what Stem is and asks for a model.
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await expect(page.getByText("One API key and we can start chatting.")).toBeVisible();
  await expect(page.getByRole("button", { name: /guided tour/ })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("first-launch.png"), animations: "disabled" });
  await hydrated(page);
  await page.getByRole("button", { name: "Use Claude Code or Codex instead" }).click();

  // The harness sheet, on a CLI through a paired runner.
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Name").fill("Claude on Workstation");
  await sheet.getByLabel("Runner").click();
  await page.getByRole("option", { name: "Add a runner…" }).click();
  await expect(sheet.getByRole("heading", { name: "First, put Dispand on HTTPS" })).toBeVisible();
  runner = await FakeRunner.pair(page, "Workstation");
  await expect(sheet.getByLabel("Runner", { exact: true })).toContainText("Workstation", { timeout: 15_000 });
  await sheet.getByRole("button", { name: "Create harness" }).click();
  await expect(sheet).toHaveCount(0);

  // Stem is made on the new harness at once: no second choice.
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await expect(page.getByText("Describe your business or use case and how you'd like to automate it.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("assistant-welcome.png"), animations: "disabled" });
  const [harness] = await rpc<{ id: string }[]>(page, "harnesses/list");
  const harnessId = harness!.id;
  const { agentId } = await rpc<{ agentId: string }>(page, "agents/assistant");
  expect(await rpc(page, "agents/get", { id: agentId })).toMatchObject({
    name: "Stem",
    harnessId,
    systemPrompt: expect.stringMatching(/^You are Stem, the built-in agent of this Dispand workspace/),
  });

  // Its platform skill is there at once, without a restart.
  await openWorkspacePage(page, "Skills");
  await expect(page.getByText("dispand-platform")).toBeVisible();

  // The app opens on a new conversation with it.
  await page.goto("/");
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await expect(page.getByText("Describe your business or use case and how you'd like to automate it.")).toBeVisible();

  // The rest of a custom setup: an agent, a manual workflow, a widget on a page.
  await page.goto(`/settings/agents/new?harness=${harnessId}`);
  await hydrated(page);
  await page.getByLabel("Name").fill("Writer");
  await page.getByLabel("System prompt").fill("You write short, clear notes.");
  await page.getByRole("button", { name: "Create agent" }).click();

  // CTA: a manual workflow, named "xyz".
  await page.getByRole("link", { name: "Configure a manual workflow" }).click();
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("xyz");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  // CTA: add it to a new page, where the owner renames the widget.
  await page.getByRole("button", { name: "Add to a page: xyz" }).click();
  await page.getByRole("menuitem", { name: "New page" }).click();
  await page.getByRole("main").getByRole("link", { name: "xyz", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);
  await expect(page.getByRole("region", { name: "xyz" })).toBeVisible();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Widget title").fill("Start xyz now");
  await page.getByLabel("Widget title").press("Enter");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("region", { name: "Start xyz now" })).toBeVisible();
});
