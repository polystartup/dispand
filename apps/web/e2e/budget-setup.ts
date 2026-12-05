import { type Page, test } from "@playwright/test";
import type { FakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";

/** The WCAG levels an axe check covers. */
export const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/**
 * A cloud harness on fake model `modelName` at a dollar a million tokens, and agent `agentName` on
 * it: a first call's worst case is a few cents, more than a one-cent budget or limit allows.
 */
export async function pricedAgent(page: Page, model: FakeModel, modelName: string, agentName: string) {
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: `${agentName}'s model`,
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: modelName,
    systemPrompt: "",
  });
  await rpc(page, "spending/setPrice", {
    harnessId: harness.id,
    model: modelName,
    price: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
  });
  return rpc<{ id: string }>(page, "agents/create", { name: agentName, harnessId: harness.id, systemPrompt: "" });
}

/** The page in light and dark, for the pull request. */
export async function shoot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
}
