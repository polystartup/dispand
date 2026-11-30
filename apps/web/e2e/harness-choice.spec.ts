import { expect, test } from "@playwright/test";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// Own app and database (see playwright.config.ts): choosing where Stem runs needs a first launch, and
// every other chain starts Stem with `stem()`. Nothing here depends on another spec.

const cloud = (name: string) => ({
  type: "cloud",
  name,
  kind: "openai-compatible",
  baseUrl: "http://127.0.0.1:9/v1",
  model: `${name}-model`,
  systemPrompt: "",
});

test("with several harnesses, the owner picks the one Stem runs on", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await hydrated(page);
  await page.getByLabel("Name").fill("Ada");
  await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/assistant$/);

  await rpc(page, "harnesses/create", cloud("First"));
  const second = await rpc<{ id: string }>(page, "harnesses/create", cloud("Second"));
  await page.reload();
  await hydrated(page);
  await page.getByRole("combobox", { name: "Harness" }).selectOption({ label: "Second" });
  await page.getByRole("button", { name: "Start Stem" }).click();
  await expect(page.getByText("Describe your business or use case and how you'd like to automate it.")).toBeVisible();

  const stem = (await rpc<{ name: string; harnessId: string; builtIn?: string }[]>(page, "agents/list")).find((a) => a.name === "Assistant");
  expect(stem?.harnessId).toBe(second.id);
});
