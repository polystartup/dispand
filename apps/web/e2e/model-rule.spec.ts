import { expect, test, type Page } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { rpc, writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// An agent's model by "Match tags": the editor's switch, tags and matches, read by axe in both modes, on a phone too.

async function open(page: Page) {
  const agent = await writer(page);
  const scout = await rpc<{ id: string }>(page, "agents/create", { name: `Scout ${Date.now()}`, harnessId: agent.harnessId, systemPrompt: "" });
  await page.goto(`/settings/agents/${scout.id}`);
  await hydrated(page);
  return { scout, harnessId: agent.harnessId };
}

test("an agent saved with a harness tag matches that harness, and both modes pass axe", async ({ page }) => {
  const { scout, harnessId } = await open(page);
  const model = page.getByRole("region", { name: "Model" });
  // The section comes with the agent's data, after hydration: axe finds nothing to read before it.
  await expect(model).toBeVisible();
  expect(await axeViolations(page, "section[aria-labelledby=agent-model]")).toEqual([]);
  await page.getByRole("button", { name: "Match tags" }).click();
  await expect(page.getByText("Select a tag to find matching models.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.getByRole("group", { name: "Harness" }).getByRole("button", { name: "Writer's model" }).click();
  await expect(model.getByText("1 match")).toBeVisible();
  expect(await axeViolations(page, "section[aria-labelledby=agent-model]")).toEqual([]);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Agent saved.")).toBeVisible();
  const saved = await rpc<{ modelRule: { harness: string[] } | null }>(page, "agents/get", { id: scout.id });
  expect(saved.modelRule?.harness).toEqual([harnessId]);
});

test("on a phone, the tags and the matches fit and pass axe", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole("button", { name: "Match tags" }).click();
  await page.getByRole("group", { name: "Harness" }).getByRole("button", { name: "Writer's model" }).click();
  await page.getByRole("button", { name: /1 match/ }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "writer-model" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await axeViolations(page, "section[aria-labelledby=agent-model]")).toEqual([]);
});
