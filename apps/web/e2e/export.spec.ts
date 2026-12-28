import { readFile } from "node:fs/promises";
import { expect as baseExpect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { hydrated } from "./hydrated.ts";
import { leftRunnersGone, rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });

// It gives back what it takes: the workspace is released, and its notices closed.
test("the owner moves the workspace with an encrypted file: read-only here, told in the Inbox, then released", async ({ page }) => {
  await openApp(page);
  const [scope] = await rpc<{ workspaceId: string; workspaceName: string }[]>(page, "workspace/managed");
  const name = scope!.workspaceName;
  await leftRunnersGone(page);
  await page.goto("/settings/people");
  await hydrated(page);
  // On a phone: nothing past its edge, each button as wide as the dialog, the main one first.
  await page.setViewportSize({ width: 360, height: 740 });
  const opener = page.getByRole("button", { name: "Download an encrypted copy" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: `Download an encrypted copy of ${name}` });
  await expect(dialog.getByRole("heading", { name: `Download an encrypted copy of ${name}` })).toBeFocused();
  const download = dialog.getByRole("button", { name: "Download", exact: true });
  await expect(download).toBeVisible();
  const [main, cancel, box] = await Promise.all([download.boundingBox(), dialog.getByRole("button", { name: "Cancel" }).boundingBox(), dialog.boundingBox()]);
  expect(main!.y).toBeLessThan(cancel!.y);
  expect(main!.width).toBe(cancel!.width);
  expect(main!.width).toBeGreaterThan(box!.width - 60);
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 900 });

  await opener.click();
  await dialog.getByRole("button", { name: "Suggest one" }).click();
  await dialog.getByRole("radio", { name: /^Move with this file/ }).check();
  await dialog.getByLabel("Enter your password to continue").fill("correct horse battery");
  expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
  const saved = page.waitForEvent("download");
  await download.click();
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/^[a-z0-9-]+-\d{4}-\d\d-\d\d\.dispand$/);
  expect((await readFile(await file.path())).subarray(0, 21).toString()).toBe("age-encryption.org/v1");
  await expect(dialog.getByRole("status")).toContainText(`${name} is now read-only here`);
  await dialog.getByRole("button", { name: "Close" }).click();

  // Built from the test's own workspace name.
  // nosemgrep
  const banner = page.getByText(new RegExp(`^${name} was exported to move on .+\\. This copy is read-only\\.$`));
  await expect(banner).toBeVisible();
  await page.goto("/inbox");
  await hydrated(page);
  // Built from the test's own workspace name.
  // nosemgrep
  const notice = page.getByRole("article", { name: new RegExp(`exported ${name} on .+, including your private conversations`) });
  await expect(notice.getByRole("link", { name: "What an export holds" })).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);

  await page.getByRole("button", { name: `Release ${name}` }).click();
  const release = page.getByRole("dialog", { name: `Release ${name}?` });
  await expect(release.getByText("both will run the same triggers and schedules")).toBeVisible();
  expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
  // Asked again only when five minutes have gone since the download.
  await release.getByRole("button", { name: `Release ${name}` }).click();
  await expect(banner).toBeHidden();
  // Closed once the workspace takes changes again.
  await notice.getByRole("button").click();
  // Among the done ones, with nothing left to press.
  await expect(notice.getByRole("button")).toHaveCount(0);
});
