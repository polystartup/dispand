import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { previewDraft } from "../../../packages/domain/src/plugins/setup-draft.ts";
import { rpc } from "./fixtures.ts";
import { openWorkspacePage } from "./session.ts";

// A manager exports the workspace's setup from the Installed tab: the dialog says what stays behind,
// and the downloaded file is a draft the reader (`previewDraft`, which Stem's draft path runs) accepts.
test("a manager exports the setup, and the downloaded file is a draft the reader accepts", async ({ page }) => {
  await rpc(page, "tables/create", { name: "Export clients" });
  await page.goto("/");
  await openWorkspacePage(page, "Plugins");
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Installed" }).click();
  await page.getByRole("button", { name: "Export setup" }).click();

  const dialog = page.getByRole("dialog", { name: "Export setup" });
  await expect(dialog.getByRole("group", { name: "Tables" }).getByRole("checkbox", { name: "Export clients" })).toBeChecked();
  await expect(dialog.getByText("Stays behind")).toBeVisible();
  await expect(dialog.getByLabel("Business name")).not.toHaveValue("");
  await dialog.getByLabel("Business name").fill("Acme Law");

  const download = page.waitForEvent("download");
  await expect(dialog.getByRole("button", { name: "Download" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Download" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Acme Law.dispand-setup.json");
  const draft: unknown = JSON.parse(await readFile(await file.path(), "utf8"));
  expect(draft).toMatchObject({ business: "Acme Law", tables: expect.arrayContaining([expect.objectContaining({ name: "Export clients" })]) });
  expect(previewDraft(draft, () => "harness")).not.toHaveProperty("problems");
  await expect(page.getByRole("status").filter({ hasText: "Setup exported." })).toBeVisible();
});
