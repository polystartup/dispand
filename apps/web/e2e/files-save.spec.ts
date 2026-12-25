import { expect as baseExpect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { FakeRunner } from "./fake-runner.ts";
import { jobTool, rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

// Generous waits: on a loaded machine the run, its stream and the fake runner can each take a few seconds.
const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
test.describe.configure({ timeout: 120_000 });

const REPORT = "week,orders\n51,42\n52,57\n";

test("a file the agent hands over shows as a card in its chat, and the browser saves it", async ({ page }, testInfo) => {
  await openApp(page);
  const runner = await FakeRunner.pair(page, "Files workstation");
  const shoot = (name: string) => page.screenshot({ path: testInfo.outputPath(name + ".png"), animations: "disabled" });
  const language = async (value: "fr" | null) => {
    const res = await page.request.post("/api/auth/update-user", { data: { language: value }, headers: { origin: new URL(page.url()).origin } });
    expect(res.ok()).toBe(true);
  };
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Claude on Files workstation",
      runnerId: runner.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Report writer", harnessId: harness.id, systemPrompt: "Write reports." });
    await rpc(page, "triggers/create", { agentId: agent.id, name: "Talk", config: { kind: "manual", placement: "chat" } });

    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`/assistant?agent=${agent.id}&run=new`);
    const chat = page.getByRole("region", { name: "Report writer" });
    await chat.getByLabel("Message", { exact: true }).fill("Send me this week's orders as a CSV.");
    await chat.getByRole("button", { name: "Send" }).click();
    const { start } = await runner.waitFor("session.start", WAIT_MS);
    await runner.waitFor("session.send", WAIT_MS);
    runner.emit(start.sessionId, { type: "text", delta: "Here is this week's report." });
    await expect(chat.getByText("Here is this week's report.")).toBeVisible();
    await shoot("before-1280-light");
    // The Job's page, in a tab of its own: no Files list yet.
    await expect(page).toHaveURL(/\/assistant\?(.+&)?run=run_/);
    const runId = new URL(page.url()).searchParams.get("run")!;
    const jobPage = await page.context().newPage();
    await jobPage.setViewportSize({ width: 1280, height: 844 });
    await jobPage.goto(`/settings/workflows/runs/${runId}`);
    await expect(jobPage.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(jobPage.getByRole("region", { name: "Files" })).toHaveCount(0);
    await jobPage.screenshot({ path: testInfo.outputPath("page-before-1280-light.png"), animations: "disabled" });

    const saved = await jobTool<{ attachmentId: string; size: number }>(page, start.jobToken!, "files_save", { name: "weekly-orders.csv", text: REPORT });
    expect(saved.size).toBe(REPORT.length);
    const card = chat.getByRole("region", { name: "File from the agent: weekly-orders.csv" });
    await expect(card).toContainText("weekly-orders.csv");
    const link = card.getByRole("link", { name: "Download weekly-orders.csv" });
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await link.focus();
    await expect(link).toBeFocused();

    // Saved by the browser under its name, with its bytes: never opened in the app.
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    expect(download.suggestedFilename()).toBe("weekly-orders.csv");
    expect(await readFile(await download.path(), "utf8")).toBe(REPORT);

    for (const [width, height] of [
      [1280, 844],
      [360, 780],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await card.scrollIntoViewIfNeeded();
        await expect(card).toBeInViewport();
        await shoot(`after-${width}-${colorScheme}`);
      }
    }

    // On the Job's page, the same file, once, with its download.
    await jobPage.reload();
    const files = jobPage.getByRole("region", { name: "Files" });
    await expect(files.getByRole("link", { name: "Download weekly-orders.csv" })).toHaveAttribute("href", `/files/${saved.attachmentId}`);
    await expect(files.getByRole("listitem")).toHaveCount(1);
    for (const [width, height] of [
      [1280, 844],
      [360, 780],
    ] as const) {
      await jobPage.setViewportSize({ width, height });
      for (const colorScheme of ["light", "dark"] as const) {
        await jobPage.emulateMedia({ colorScheme });
        await files.scrollIntoViewIfNeeded();
        await jobPage.screenshot({ path: testInfo.outputPath(`page-after-${width}-${colorScheme}.png`), animations: "disabled" });
      }
    }
    await jobPage.close();

    await language("fr");
    await page.reload();
    const french = page.getByRole("region", { name: "Report writer" }).getByRole("region", { name: "Fichier de l'agent : weekly-orders.csv" });
    await expect(french.getByRole("link", { name: "Télécharger weekly-orders.csv" })).toBeVisible();
    await french.scrollIntoViewIfNeeded();
    await shoot("after-360-dark-fr");
    await page.goto(`/settings/workflows/runs/${runId}`);
    const fichiers = page.getByRole("region", { name: "Fichiers" });
    await expect(fichiers.getByRole("link", { name: "Télécharger weekly-orders.csv" })).toBeVisible();
    await fichiers.scrollIntoViewIfNeeded();
    await shoot("page-after-360-dark-fr");
  } finally {
    await language(null);
    await page.emulateMedia({ colorScheme: null });
    runner.close();
  }
});
